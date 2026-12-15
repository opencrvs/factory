import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { lineBranch, type HotfixConfig } from './config.ts';
import type { HotfixGithub, LinkedBranchResult } from './github.ts';
import { checkIssue, rejectionComment, REJECTED_MARKER, type IssueCheck } from './issue.ts';
import { changelogSection, describeReleaseNotes, openReleaseNotesPullRequest, releaseLine, type DocsGithub, type ReleaseNotesResult, type ReleaseResult } from './release.ts';
import { readHotfixStatus, skipComment, skipMarker, type HotfixStatus } from './status.ts';
import type { RejectedIssue } from './issue.ts';

/** The card that the session of a tool call works on. */
export interface BoundCard {
  board: string | null;
  /** The phase of the card. */
  stage: string | undefined;
  title: string;
  /** The URL of the issue of the card, or null for a card with no issue. */
  issueUrl: string | null;
}

export interface HotfixToolsOptions {
  config: HotfixConfig;
  github: HotfixGithub;
  docs: DocsGithub;
  boardKey: string;
  phases: { check: string; build: string; forwardMerge: string; release: string };
  /** The card of the session that calls the tool, or null when the session works on no card. */
  cardOf: (requestContext: RequestContext | undefined) => Promise<BoundCard | null>;
}

/** The line in the title of a release card: "Release 2.0.x" → `2.0.x`. */
export function lineOfReleaseCard(title: string): string | null {
  return /^\s*release\s+v?(\d+\.\d+\.x)\b/i.exec(title)?.[1] ?? null;
}

function issueNumberOf(card: BoundCard, config: HotfixConfig): number | null {
  const { owner, repo } = config.repository;
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\/?$/.exec(card.issueUrl ?? '');
  if (!match || `${match[1]}/${match[2]}`.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return null;
  return Number(match[3]);
}

/** Refuses a tool call that does not come from the session of the right card. Returns the reason, or null when the call may go on. */
export function refusal(card: BoundCard | null, options: Pick<HotfixToolsOptions, 'boardKey' | 'config'>, need: { stages: readonly string[]; issue?: number }): string | null {
  if (!card || card.board !== options.boardKey) return `Only the session of a card on the hotfix board can call this tool.`;
  if (!card.stage || !need.stages.includes(card.stage)) return `The card is in "${card.stage ?? 'no phase'}". This tool works only in: ${need.stages.join(', ')}.`;
  if (need.issue !== undefined && issueNumberOf(card, options.config) !== need.issue) return `The card is not the card of issue #${need.issue}.`;
  return null;
}

/**
 * Checks a hotfix issue. When the factory rejects it, posts the comment that
 * gives the reason, one time, from the session of the card in Check.
 */
export async function checkIssueTool(options: HotfixToolsOptions, card: BoundCard | null, issue: number): Promise<IssueCheck & { commentUrl?: string; refused?: string }> {
  const found = await options.github.getIssue(issue);
  if (!found) return { ok: false, issue, code: 'no-version', reason: `There is no issue #${issue} in ${options.config.repository.owner}/${options.config.repository.repo}.` };
  const check = checkIssue(options.config, found);
  if (check.ok) return check;
  const refused = refusal(card, options, { stages: [options.phases.check], issue });
  if (refused) return { ...check, refused: `The tool did not post the rejection comment. ${refused}` };
  if ((await options.github.factoryComments(issue)).some(body => body.includes(REJECTED_MARKER) && body.includes(check.reason))) return check;
  const { url } = await options.github.comment(issue, rejectionComment(check));
  return { ...check, commentUrl: url };
}

/** What the agent of Forward merge does next for each target, in words. */
export function nextSteps(status: HotfixStatus): string[] {
  const steps: string[] = [];
  const original = status.original.pullRequest;
  if (!original) return [`The original pull request from ${status.original.head} into ${status.original.base} does not exist.`];
  if (original.state !== 'merged') return [`The original pull request #${original.number} is ${original.state}, not merged.`];
  const pick = status.original.cherryPick;
  const command = pick ? `git cherry-pick -x ${pick.mainline ? '-m 1 ' : ''}${pick.commits.join(' ')}` : 'git cherry-pick -x <commit>';
  for (const target of status.forward) {
    if (target.pullRequest?.state === 'merged') steps.push(`${target.target}: #${target.pullRequest.number} is merged. Nothing to do.`);
    else if (target.pullRequest?.state === 'open') steps.push(`${target.target}: #${target.pullRequest.number} is open. Update the branch ${target.head} only if it does not have the fix yet. Do not open a second pull request.`);
    else if (target.skipped) steps.push(`${target.target}: skipped (${target.skipped}). Nothing to do.`);
    else if (target.pullRequest?.state === 'closed') steps.push(`${target.target}: #${target.pullRequest.number} was closed without a merge. Do not open it again: report the outcome to a person.`);
    else steps.push(`${target.target}: make ${target.head} from origin/${target.base}, run \`${command}\`, push it and open the pull request into ${target.base}.`);
  }
  return steps;
}

/**
 * Makes the branch of a pull request of the hotfix as a linked branch of the
 * issue, from the head of its base branch, before the agent pushes to it. A
 * pull request from a linked branch shows on the issue, also when it goes into
 * a release line. Closing keywords link a pull request only into the default
 * branch. The original branch is made in Building, a forward branch in
 * Forward merge.
 */
export async function prepareBranchTool(
  options: HotfixToolsOptions,
  card: BoundCard | null,
  input: { issue: number; target: string },
): Promise<{ ok: boolean; message: string; head?: string; base?: string; result?: LinkedBranchResult; next?: string }> {
  const refused = refusal(card, options, { stages: [options.phases.build, options.phases.forwardMerge], issue: input.issue });
  if (refused) return { ok: false, message: refused };
  const found = await options.github.getIssue(input.issue);
  const check = found ? checkIssue(options.config, found) : null;
  if (!check?.ok) return { ok: false, message: check ? check.reason : `There is no issue #${input.issue}.` };
  const entry = input.target === check.line ? check.original : check.forward.find(target => target.target === input.target);
  if (!entry) return { ok: false, message: `${input.target} is not a target of #${input.issue}. The targets are: ${[check.line, ...check.forward.map(target => target.target)].join(', ')}.` };
  const isOriginal = entry === check.original;
  const stage = isOriginal ? options.phases.build : options.phases.forwardMerge;
  if (card!.stage !== stage) return { ok: false, message: `Prepare the branch of ${input.target} in the stage "${stage}".` };
  const result = await options.github.linkedBranch(input.issue, entry.head, entry.base);
  const next = `git fetch origin ${entry.base}:refs/remotes/origin/${entry.base} ${entry.head}:refs/remotes/origin/${entry.head} && git checkout -B ${entry.head} origin/${entry.head}`;
  if (result.status === 'failed') return { ok: false, message: result.message, head: entry.head, base: entry.base, result };
  const message =
    result.status === 'created'
      ? `Made ${entry.head} from ${entry.base} as a linked branch of #${input.issue}. Check it out, commit on it and push to it. Its pull request shows on the issue.`
      : result.linked
        ? `${entry.head} already exists and is linked to #${input.issue}. Check it out and continue on it.`
        : `${entry.head} already exists, but it is not linked to #${input.issue}, and GitHub cannot link it now. Continue on it. In the pull request description, say that a person must link the pull request to the issue in its Development sidebar.`;
  return { ok: true, message, head: entry.head, base: entry.base, result, next };
}

export async function statusTool(options: HotfixToolsOptions, issue: number): Promise<(HotfixStatus & { nextSteps: string[] }) | RejectedIssue> {
  const status = await readHotfixStatus(options.config, options.github, issue);
  return 'stage' in status ? { ...status, nextSteps: nextSteps(status) } : status;
}

export async function skipTargetTool(options: HotfixToolsOptions, card: BoundCard | null, input: { issue: number; target: string; reason: string }): Promise<{ ok: boolean; message: string; commentUrl?: string }> {
  const refused = refusal(card, options, { stages: [options.phases.forwardMerge], issue: input.issue });
  if (refused) return { ok: false, message: refused };
  const status = await readHotfixStatus(options.config, options.github, input.issue);
  if (!('stage' in status)) return { ok: false, message: status.reason };
  const target = status.forward.find(entry => entry.target === input.target);
  if (!target) return { ok: false, message: `${input.target} is not a forward target of #${input.issue}. The targets are: ${status.forward.map(entry => entry.target).join(', ')}.` };
  if (target.pullRequest && target.pullRequest.state !== 'closed') return { ok: false, message: `${input.target} has the pull request #${target.pullRequest.number}. Close it first if the fix does not apply there.` };
  if ((await options.github.factoryComments(input.issue)).some(body => body.includes(skipMarker(input.target)))) return { ok: true, message: `${input.target} is already skipped.` };
  const { url } = await options.github.comment(input.issue, skipComment(input.target, input.reason));
  return { ok: true, message: `Skipped ${input.target}. A person confirms the skip on the card before it can go to Done.`, commentUrl: url };
}

export async function releaseTool(options: HotfixToolsOptions, card: BoundCard | null, input: { line: string; confirmOpenPullRequests?: boolean }): Promise<ReleaseResult | { status: 'refused'; message: string }> {
  const refused = refusal(card, options, { stages: [options.phases.release] });
  if (refused) return { status: 'refused', message: refused };
  if (card!.issueUrl) return { status: 'refused', message: 'This card is an issue, not a release card. A person adds a release card "Release <line>" with New card on the hotfix board.' };
  const line = lineOfReleaseCard(card!.title);
  if (line !== input.line) return { status: 'refused', message: `The card title "${card!.title}" names the line ${line ?? '(none)'}, not ${input.line}. Name the card "Release <line>", for example "Release 2.0.x".` };
  return releaseLine(options.config, options.github, options.docs, input);
}

export async function releaseNotesTool(options: HotfixToolsOptions, card: BoundCard | null, version: string): Promise<ReleaseNotesResult | { status: 'refused'; message: string }> {
  const refused = refusal(card, options, { stages: [options.phases.release] });
  if (refused) return { status: 'refused', message: refused };
  const line = lineOfReleaseCard(card!.title);
  if (!line || !version.startsWith(line.replace(/x$/, ''))) return { status: 'refused', message: `${version} is not on the line of the card "${card!.title}".` };
  const tag = `v${version}`;
  if (!(await options.github.tagExists(tag))) return { status: 'refused', message: `The tag ${tag} does not exist. Release the line first with hotfix_release.` };
  const changelog = await options.github.fileAt('CHANGELOG.md', tag);
  const notes = changelog === null ? null : changelogSection(changelog, version);
  if (!notes) return { status: 'refused', message: `CHANGELOG.md at ${tag} has no notes for ${version}.` };
  return openReleaseNotesPullRequest(options.config, options.docs, { version, notes });
}

const issueInput = z.object({ issue: z.number().int().positive().describe('The number of the hotfix issue in the repository of the release lines.') });

/** The agent tools of the hotfix board. HotfixIntegration gives them to every session. The tools that change something refuse a call from a session of another card. */
export function createHotfixTools(options: HotfixToolsOptions) {
  const { owner, repo } = options.config.repository;
  const card = (context: { requestContext?: RequestContext } | undefined) => options.cardOf(context?.requestContext);
  return {
    hotfix_check_issue: createTool({
      id: 'hotfix_check_issue',
      description: [
        `Check a hotfix issue of ${owner}/${repo}: it must have exactly one version label (hotfix:<line>) for a supported line (${options.config.supportedLines.join(', ')}).`,
        'Returns the line, whether it is a security issue, the original pull request (base and head branch) and the forward-merge targets.',
        'When the issue is rejected and the session works the card in Check, it posts the comment that gives the reason, one time.',
      ].join(' '),
      inputSchema: issueInput,
      execute: async (input, context) => checkIssueTool(options, await card(context), input.issue),
    }),
    hotfix_prepare_branch: createTool({
      id: 'hotfix_prepare_branch',
      description: [
        'Make the branch of a hotfix pull request as a linked branch of the issue, from the head of its base branch, before you commit and push.',
        'A pull request from a linked branch shows on the issue, also when it goes into a release line: closing keywords link a pull request only into the default branch.',
        'Call it in Building with the line of the issue (target 2.0.x makes hotfix/<issue>-20x), and in Forward merge with each forward target (2.1.x, develop). It changes nothing when the branch exists.',
      ].join(' '),
      inputSchema: issueInput.extend({ target: z.string().min(1).describe('The line of the issue for the original branch, or a forward target such as 2.1.x or develop.') }),
      execute: async (input, context) => prepareBranchTool(options, await card(context), input),
    }),
    hotfix_status: createTool({
      id: 'hotfix_status',
      description: [
        `Read the pull requests of a hotfix issue of ${owner}/${repo} by their branch names: the original pull request, how it was merged and the commits to cherry-pick,`,
        'and for each forward target its pull request or skip. Returns the stage that the card waits for and the next step for each target. It changes nothing.',
      ].join(' '),
      inputSchema: issueInput,
      execute: async input => statusTool(options, input.issue),
    }),
    hotfix_skip_target: createTool({
      id: 'hotfix_skip_target',
      description: [
        'Record on the issue that the factory opens no forward-merge pull request into a target, because the change is empty there after the conflicts are resolved.',
        'A person must confirm the skip on the card before it goes to Done. Only the session of the card in Forward merge can call it.',
      ].join(' '),
      inputSchema: issueInput.extend({
        target: z.string().min(1).describe('The target, for example 2.1.x or develop.'),
        reason: z.string().min(10).max(2000).describe('Why the fix does not apply to the target. A person reads it.'),
      }),
      execute: async (input, context) => skipTargetTool(options, await card(context), input),
    }),
    hotfix_release: createTool({
      id: 'hotfix_release',
      description: [
        `Release the next patch of a supported line of ${owner}/${repo}: check the version, the tag, the draft release and CHANGELOG.md, make the tag on the head of release/<line>,`,
        'publish the draft release with the notes from CHANGELOG.md, and open the release notes pull request in the documentation repository.',
        'Returns needs-confirmation, with the open hotfix pull requests into the line, until the person confirms. Only the session of a release card in Release can call it.',
      ].join(' '),
      inputSchema: z.object({
        line: z.string().regex(/^\d+\.\d+\.x$/).describe('The line, for example 2.0.x. It must be the line in the card title.'),
        confirmOpenPullRequests: z.boolean().optional().describe('Set it only after the person confirmed the release, although hotfix pull requests into the line are still open.'),
      }),
      execute: async (input, context) => {
        const result = await releaseTool(options, await card(context), input);
        if (result.status !== 'released') return result;
        return { ...result, branch: lineBranch(result.line), releaseNotesSummary: describeReleaseNotes(result.releaseNotes, options.config.documentationRepository) };
      },
    }),
    hotfix_release_notes: createTool({
      id: 'hotfix_release_notes',
      description:
        'Open or update the release notes pull request in the documentation repository for a released patch version, for example after it failed in hotfix_release. Only the session of a release card in Release can call it.',
      inputSchema: z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/).describe('The released version, for example 2.0.9.') }),
      execute: async (input, context) => releaseNotesTool(options, await card(context), input.version),
    }),
  };
}
