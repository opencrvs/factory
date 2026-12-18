import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { lineBranch, repositoryName, sameRepository, type HotfixConfig } from './config.ts';
import type { HotfixGithub, LinkedBranchResult } from './github.ts';
import { checkIssue, rejectionComment, REJECTED_MARKER, type IssueCheck, type RejectedIssue } from './issue.ts';
import { changelogSection, describeReleaseNotes, openReleaseNotesPullRequest, releaseLine, type DocsGithub, type ReleaseNotesResult, type ReleaseResult } from './release.ts';
import {
  checkSecurityIssue,
  disclosedComment,
  embargoLineSync,
  issueRefOf,
  patchComment,
  readSecurityStatus,
  savedPatches,
  type HotfixIssueRef,
  type LineSync,
  type SavedPatch,
  type SecuritySites,
} from './security.ts';
import { findCherryPick, readHotfixStatus, skipComment, skipMarker, type CherryPick, type DisclosureTarget, type HotfixStatus } from './status.ts';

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
  /** The repository of the release lines. */
  github: HotfixGithub;
  docs: DocsGithub;
  /** The GitHub clients of the security mode, or null when the security mode is off. */
  security?: SecuritySites | null;
  boardKey: string;
  phases: { check: string; build: string; forwardMerge: string; release: string; disclose: string };
  /** The card of the session that calls the tool, or null when the session works on no card. */
  cardOf: (requestContext: RequestContext | undefined) => Promise<BoundCard | null>;
}

type ToolScope = Pick<HotfixToolsOptions, 'boardKey' | 'config' | 'security'>;

/** The line in the title of a release card: "Release 2.0.x" → `2.0.x`. */
export function lineOfReleaseCard(title: string): string | null {
  return /^\s*release\s+v?(\d+\.\d+\.x)\b/i.exec(title)?.[1] ?? null;
}

/** The issue of the card, from its URL: in the repository of the release lines, or in the security repository. */
function cardIssue(card: BoundCard | null, options: ToolScope): HotfixIssueRef | null {
  return card ? issueRefOf(card.issueUrl, options.config, options.security?.config) : null;
}

/** True when the session works on a card of an issue of the security repository. */
function isSecurityCard(card: BoundCard | null, options: ToolScope): boolean {
  return Boolean(options.security) && (cardIssue(card, options)?.security ?? false);
}

/** The repository of the issues: the security repository for a security card, else the repository of the release lines. */
function issuesOf(options: HotfixToolsOptions, security: boolean): { github: HotfixGithub; name: string } {
  return security && options.security
    ? { github: options.security.issues, name: repositoryName(options.security.config.issues) }
    : { github: options.github, name: repositoryName(options.config.repository) };
}

function checkFor(options: HotfixToolsOptions, security: boolean, issue: { number: number; labels: readonly string[]; body?: string | null }): IssueCheck {
  return security && options.security ? checkSecurityIssue(options.config, options.security.config, issue) : checkIssue(options.config, issue);
}

/** Refuses a tool call that does not come from the session of the right card. Returns the reason, or null when the call may go on. */
export function refusal(card: BoundCard | null, options: ToolScope, need: { stages: readonly string[]; issue?: number }): string | null {
  if (!card || card.board !== options.boardKey) return `Only the session of a card on the hotfix board can call this tool.`;
  if (!card.stage || !need.stages.includes(card.stage)) return `The card is in "${card.stage ?? 'no phase'}". This tool works only in: ${need.stages.join(', ')}.`;
  if (need.issue !== undefined && cardIssue(card, options)?.number !== need.issue) return `The card is not the card of issue #${need.issue}.`;
  return null;
}

/** Reads the hotfix of an issue: of the security repository for a security card, else of the repository of the release lines. */
export async function readStatus(options: HotfixToolsOptions, security: boolean, issue: number): Promise<HotfixStatus | RejectedIssue> {
  if (security && options.security) return readSecurityStatus(options.config, options.github, options.security, issue);
  return readHotfixStatus(options.config, options.github, issue);
}

/**
 * Checks a hotfix issue. When the factory rejects it, posts the comment that
 * gives the reason, one time, from the session of the card in Check. For a
 * card of the security repository, it reads the issue there.
 */
export async function checkIssueTool(options: HotfixToolsOptions, card: BoundCard | null, issue: number): Promise<IssueCheck & { commentUrl?: string; refused?: string }> {
  const security = isSecurityCard(card, options);
  const issues = issuesOf(options, security);
  const found = await issues.github.getIssue(issue);
  if (!found) return { ok: false, issue, code: 'no-version', reason: `There is no issue #${issue} in ${issues.name}.` };
  const check = checkFor(options, security, found);
  if (check.ok) return check;
  const refused = refusal(card, options, { stages: [options.phases.check], issue });
  if (refused) return { ...check, refused: `The tool did not post the rejection comment. ${refused}` };
  if ((await issues.github.factoryComments(issue)).some(body => body.includes(REJECTED_MARKER) && body.includes(check.reason))) return check;
  const { url } = await issues.github.comment(issue, rejectionComment(check));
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
  const where = status.embargo ? ` in ${status.codeRepository}` : '';
  for (const target of status.forward) {
    if (target.pullRequest?.state === 'merged') steps.push(`${target.target}: #${target.pullRequest.number} is merged. Nothing to do.`);
    else if (target.pullRequest?.state === 'open') steps.push(`${target.target}: #${target.pullRequest.number} is open. Update the branch ${target.head} only if it does not have the fix yet. Do not open a second pull request.`);
    else if (target.skipped) steps.push(`${target.target}: skipped (${target.skipped}). Nothing to do.`);
    else if (target.pullRequest?.state === 'closed') steps.push(`${target.target}: #${target.pullRequest.number} was closed without a merge. Do not open it again: report the outcome to a person.`);
    else steps.push(`${target.target}: make ${target.head} from origin/${target.base}${where}, run \`${command}\`, push it and open the pull request into ${target.base}${where}.`);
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
 *
 * For a security card, the branch is in the embargo repository, linked to the
 * security issue. First the embargo branch of the line must have the head of
 * the same branch in the repository of the release lines. When it does not,
 * the tool returns the command that replaces the embargo branch with the
 * public one. When the embargo branch has a fix that is not public yet, the
 * command merges the public branch into it instead, so that the fix stays.
 * When that merge has conflicts, the agent resolves them in a sync pull
 * request, and the tool makes no branch while the sync pull request is open.
 */
export async function prepareBranchTool(
  options: HotfixToolsOptions,
  card: BoundCard | null,
  input: { issue: number; target: string },
): Promise<{ ok: boolean; message: string; head?: string; base?: string; repository?: string; result?: LinkedBranchResult; sync?: LineSync; next?: string }> {
  const refused = refusal(card, options, { stages: [options.phases.build, options.phases.forwardMerge], issue: input.issue });
  if (refused) return { ok: false, message: refused };
  const security = isSecurityCard(card, options);
  const issues = issuesOf(options, security);
  const found = await issues.github.getIssue(input.issue);
  const check = found ? checkFor(options, security, found) : null;
  if (!check?.ok) return { ok: false, message: check ? check.reason : `There is no issue #${input.issue} in ${issues.name}.` };
  const entry = input.target === check.line ? check.original : check.forward.find(target => target.target === input.target);
  if (!entry) return { ok: false, message: `${input.target} is not a target of #${input.issue}. The targets are: ${[check.line, ...check.forward.map(target => target.target)].join(', ')}.` };
  const isOriginal = entry === check.original;
  const stage = isOriginal ? options.phases.build : options.phases.forwardMerge;
  if (card!.stage !== stage) return { ok: false, message: `Prepare the branch of ${input.target} in the stage "${stage}".` };
  const where = { head: entry.head, base: entry.base, repository: check.codeRepository };

  let sync: LineSync | undefined;
  if (security && options.security) {
    sync = await embargoLineSync(options.config, options.github, options.security, entry.base, input.issue);
    if (sync.status !== 'up-to-date') return { ok: false, message: sync.message, ...where, sync, ...('command' in sync ? { next: sync.command } : {}) };
  }
  const code = security && options.security ? options.security.embargo : options.github;
  const issueRepository = security && options.security ? options.security.config.issues : options.config.repository;
  const result = await code.linkedBranch({ repository: issueRepository, number: input.issue }, entry.head, entry.base);
  const next = `git fetch origin ${entry.base}:refs/remotes/origin/${entry.base} ${entry.head}:refs/remotes/origin/${entry.head} && git checkout -B ${entry.head} origin/${entry.head}`;
  if (result.status === 'failed') return { ok: false, message: result.message, ...where, result, sync };
  const message =
    result.status === 'created'
      ? `Made ${entry.head} from ${entry.base} as a linked branch of #${input.issue}. Check it out, commit on it and push to it. Its pull request shows on the issue.`
      : result.linked
        ? `${entry.head} already exists and is linked to #${input.issue}. Check it out and continue on it.`
        : `${entry.head} already exists, but it is not linked to #${input.issue}, and GitHub cannot link it now. Continue on it. In the pull request description, say that a person must link the pull request to the issue in its Development sidebar.`;
  const embargo = security
    ? ` Run the command in the checkout of ${check.codeRepository}, and open the pull request with gh pr create --repo ${check.codeRepository}. Never push this fix to ${repositoryName(options.config.repository)} or to another public repository before the disclosure.`
    : '';
  return { ok: true, message: `${message}${embargo}`, ...where, result, sync, next };
}

export async function statusTool(options: HotfixToolsOptions, card: BoundCard | null, issue: number): Promise<(HotfixStatus & { nextSteps: string[] }) | RejectedIssue> {
  const status = await readStatus(options, isSecurityCard(card, options), issue);
  return 'stage' in status ? { ...status, nextSteps: nextSteps(status) } : status;
}

export async function skipTargetTool(options: HotfixToolsOptions, card: BoundCard | null, input: { issue: number; target: string; reason: string }): Promise<{ ok: boolean; message: string; commentUrl?: string }> {
  const refused = refusal(card, options, { stages: [options.phases.forwardMerge], issue: input.issue });
  if (refused) return { ok: false, message: refused };
  const security = isSecurityCard(card, options);
  const status = await readStatus(options, security, input.issue);
  if (!('stage' in status)) return { ok: false, message: status.reason };
  const target = status.forward.find(entry => entry.target === input.target);
  if (!target) return { ok: false, message: `${input.target} is not a forward target of #${input.issue}. The targets are: ${status.forward.map(entry => entry.target).join(', ')}.` };
  if (target.pullRequest && target.pullRequest.state !== 'closed') return { ok: false, message: `${input.target} has the pull request #${target.pullRequest.number}. Close it first if the fix does not apply there.` };
  const issues = issuesOf(options, security);
  if ((await issues.github.factoryComments(input.issue)).some(body => body.includes(skipMarker(input.target)))) return { ok: true, message: `${input.target} is already skipped.` };
  const { url } = await issues.github.comment(input.issue, skipComment(input.target, input.reason));
  return { ok: true, message: `Skipped ${input.target}. A person confirms the skip on the card before it can go further.`, commentUrl: url };
}

/** The largest comment with a patch on the security issue. GitHub takes at most 65,536 characters. */
const MAX_PATCH_COMMENT = 60_000;

/**
 * Keeps a change to a public repository with no private copy (a patch
 * repository, such as opencrvs-countryconfig) as a patch on the security
 * issue. The factory opens its pull request at the disclosure. Only the
 * session of a security card in Building or Forward merge can call it. A
 * second call with the same patch changes nothing. A new patch for the same
 * repository and base replaces the earlier one.
 */
export async function savePatchTool(
  options: HotfixToolsOptions,
  card: BoundCard | null,
  input: { issue: number; repository: string; base: string; patch: string },
): Promise<{ ok: boolean; message: string; commentUrl?: string }> {
  const refused = refusal(card, options, { stages: [options.phases.build, options.phases.forwardMerge], issue: input.issue });
  if (refused) return { ok: false, message: refused };
  if (!isSecurityCard(card, options) || !options.security) return { ok: false, message: 'Only a card of an issue of the security repository keeps patches. For a public hotfix, open the pull request in that repository.' };
  const sites = options.security;
  const configured = sites.config.patchRepositories.find(repository => sameRepository(repository, input.repository));
  const github = configured ? sites.patch(repositoryName(configured)) : null;
  if (!configured || !github) {
    const names = sites.config.patchRepositories.map(repositoryName).join(', ') || 'none';
    return { ok: false, message: `${input.repository} is not a patch repository. The patch repositories are: ${names}.` };
  }
  const name = repositoryName(configured);
  if (!(await github.branchExists(input.base))) return { ok: false, message: `The branch ${input.base} does not exist in ${name}.` };
  const patch = `${input.patch.replace(/\s+$/, '')}\n`;
  if (!/^From [0-9a-f]{40} /m.test(patch)) return { ok: false, message: `Give the output of \`git format-patch --stdout origin/${input.base}..HEAD\` from your checkout of ${name}.` };
  const body = patchComment(name, input.base, patch);
  if (body.length > MAX_PATCH_COMMENT) return { ok: false, message: `The patch is too long for a comment (${body.length} characters, at most ${MAX_PATCH_COMMENT}). Report the outcome to a person.` };
  const existing = savedPatches(await sites.issues.factoryComments(input.issue)).find(saved => sameRepository(configured, saved.repository) && saved.base === input.base);
  if (existing?.patch === patch) return { ok: true, message: `The security issue already keeps this patch for ${name} (${input.base}).` };
  const { url } = await sites.issues.comment(input.issue, body);
  return {
    ok: true,
    message: `${existing ? 'Kept the new version of the patch. It replaces the earlier one.' : 'Kept the patch on the security issue.'} The factory opens its pull request in ${name} at the disclosure. Do not push it before.`,
    commentUrl: url,
  };
}

/** One public pull request of a disclosure, and what the agent does for it. */
export interface DisclosureStep extends DisclosureTarget {
  /** The title of the public pull request. It does not describe the vulnerability. */
  title: string;
  /** For a patch: the patch to apply with `git am`. */
  patchText?: string;
  /** For a target of the embargo repository: the commits to cherry-pick into the public repository. */
  cherryPick?: CherryPick | null;
  next: string;
}

/**
 * The command that makes the commits on the branch of a public pull request
 * of a disclosure into one commit, with the neutral title as its message.
 * Then the public history has no text of the embargo repository: no pull
 * request title, commit message, branch name or pull request number. The diff
 * does not change. The commit keeps the author of `authorRef`: the head of
 * the embargo pull request for a merge commit, otherwise `ORIG_HEAD`, the
 * last commit before the reset.
 */
export function neutralCommitCommand(base: string, title: string, authorRef = 'ORIG_HEAD'): string {
  return `git reset --soft refs/remotes/origin/${base} && git commit --author="$(git log -1 --format='%an <%ae>' '${authorRef}')" -m "${title}"`;
}

async function disclosureStep(sites: SecuritySites, status: HotfixStatus, target: DisclosureTarget, patches: readonly SavedPatch[]): Promise<DisclosureStep> {
  const title = `Security fix for ${target.target}`;
  const pull = target.pullRequest;
  const open = `gh pr create --repo ${target.repository} --base ${target.base} --head ${target.head} --title "${title}"`;
  const checkout = `git fetch origin +refs/heads/${target.base}:refs/remotes/origin/${target.base} && git checkout -B ${target.head} refs/remotes/origin/${target.base}`;
  const neutral = (authorRef?: string) =>
    `Then make one commit with a neutral message, also after you resolved conflicts: \`${neutralCommitCommand(target.base, title, authorRef)}\`. It does not change the diff.`;
  if (pull?.state === 'merged') return { ...target, title, next: `#${pull.number} is merged. Nothing to do.` };
  if (pull?.state === 'open') return { ...target, title, next: `#${pull.number} is open. Update ${target.head} only if it does not have the fix yet. Do not open a second pull request.` };
  if (pull?.state === 'closed') return { ...target, title, next: `#${pull.number} was closed without a merge. Do not open it again: report the outcome to a person.` };
  if (target.patch) {
    const saved = patches.find(patch => patch.repository.toLowerCase() === target.repository.toLowerCase() && patch.base === target.base);
    return {
      ...target,
      title,
      patchText: saved?.patch,
      next: [
        `In a checkout of ${target.repository}: \`${checkout}\`, write patchText to a file outside the checkout and run \`git am <file>\`.`,
        neutral(),
        `Push ${target.head} to origin and run \`${open}\`.`,
      ].join(' '),
    };
  }
  const embargoTarget = [status.original, ...status.forward].find(entry => entry.target === target.target);
  const embargoPull = embargoTarget?.pullRequest;
  const cherryPick = embargoTarget === status.original ? status.original.cherryPick : embargoPull ? await findCherryPick(sites.embargo, embargoPull) : null;
  if (!cherryPick) return { ...target, title, cherryPick: null, next: `The pull request into ${target.base} in ${status.codeRepository} is not merged. Report the outcome to a person.` };
  const embargo = repositoryName(sites.config.embargo);
  const commits = cherryPick.commits.join(' ');
  return {
    ...target,
    title,
    cherryPick,
    next: [
      `In the checkout of ${target.repository}: \`git fetch https://github.com/${embargo}.git ${commits} && ${checkout} && git cherry-pick ${cherryPick.mainline ? '-m 1 ' : ''}${commits}\`.`,
      'Resolve conflicts as in Forward merge, and run `git cherry-pick --continue`.',
      // A merge commit has the author of the person who merged. The head of the pull request has the author of the fix.
      neutral(cherryPick.mainline ? `${cherryPick.commits[0]}^2` : undefined),
      `Push ${target.head} to origin and run \`${open}\`.`,
    ].join(' '),
  };
}

/**
 * Starts the disclosure of a security fix: records on the security issue
 * that a person moved the card to Disclose, and returns the public pull
 * requests to open, with the commits of the embargo repository or the saved
 * patch for each. Only the session of a security card in Disclose can call
 * it, and only when every pull request in the embargo repository is merged.
 */
export async function discloseTool(
  options: HotfixToolsOptions,
  card: BoundCard | null,
  input: { issue: number },
): Promise<{ ok: boolean; message: string; targets?: DisclosureStep[]; commentUrl?: string }> {
  const refused = refusal(card, options, { stages: [options.phases.disclose], issue: input.issue });
  if (refused) return { ok: false, message: refused };
  if (!isSecurityCard(card, options) || !options.security) return { ok: false, message: 'Only a card of an issue of the security repository has a disclosure. This card is a public hotfix.' };
  const sites = options.security;
  const status = await readSecurityStatus(options.config, options.github, sites, input.issue);
  if (!('stage' in status)) return { ok: false, message: status.reason };
  if (!status.disclosure) return { ok: false, message: 'The issue has no disclosure.' };
  const waiting = [status.original, ...status.forward].filter(target => !target.skipped && target.pullRequest?.state !== 'merged');
  if (waiting.length > 0) {
    const list = waiting.map(target => (target.pullRequest ? `#${target.pullRequest.number} into ${target.base} (${target.pullRequest.state})` : `${target.base} (no pull request)`)).join(', ');
    return { ok: false, message: `Not every pull request in ${status.codeRepository} is merged: ${list}. The fix cannot be disclosed yet. Report the outcome to a person.` };
  }
  let commentUrl: string | undefined;
  if (!status.disclosure.started) commentUrl = (await sites.issues.comment(input.issue, disclosedComment(status.disclosure.targets))).url;
  const patches = savedPatches(await sites.issues.factoryComments(input.issue));
  const targets = await Promise.all(status.disclosure.targets.map(target => disclosureStep(sites, status, target, patches)));
  return {
    ok: true,
    message: `The disclosure of #${input.issue} is recorded. Open each public pull request that is missing. Their titles, descriptions and commit messages do not describe the vulnerability.`,
    targets,
    commentUrl,
  };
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

/** The agent tools of the hotfix board. HotfixIntegration gives them to every session. The tools that change something refuse a call from a session of another card. */
export function createHotfixTools(options: HotfixToolsOptions) {
  const core = repositoryName(options.config.repository);
  const security = options.security ?? null;
  const issueRepositories = security ? `${core} or, for a security card, ${repositoryName(security.config.issues)}` : core;
  const issueInput = z.object({ issue: z.number().int().positive().describe(`The number of the hotfix issue of the card, in ${issueRepositories}.`) });
  const card = (context: { requestContext?: RequestContext } | undefined) => options.cardOf(context?.requestContext);
  const securityNote = security
    ? ` For a card of an issue of ${repositoryName(security.config.issues)} (a security card), every branch and pull request is in ${repositoryName(security.config.embargo)} until the disclosure.`
    : '';
  const tools = {
    hotfix_check_issue: createTool({
      id: 'hotfix_check_issue',
      description: [
        `Check a hotfix issue of ${issueRepositories}: it must have exactly one version label (hotfix:<line>) for a supported line (${options.config.supportedLines.join(', ')}).`,
        'Returns the line, whether it is a security issue, whether its pull requests go into the embargo repository, the original pull request (base and head branch) and the forward-merge targets.',
        `When the issue is rejected and the session works the card in Check, it posts the comment that gives the reason, one time.${securityNote}`,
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
        security
          ? `For a security card, it first checks that the branch of the target in ${repositoryName(security.config.embargo)} has the head of the same branch in ${core}, and returns the command that brings the head there when it does not. When that merge has conflicts, resolve them in a sync pull request (sync.syncBranch); while a sync pull request is open, the tool makes no branch.`
          : '',
      ].join(' '),
      inputSchema: issueInput.extend({ target: z.string().min(1).describe('The line of the issue for the original branch, or a forward target such as 2.1.x or develop.') }),
      execute: async (input, context) => prepareBranchTool(options, await card(context), input),
    }),
    hotfix_status: createTool({
      id: 'hotfix_status',
      description: [
        'Read the pull requests of a hotfix issue by their branch names: the original pull request, how it was merged and the commits to cherry-pick,',
        'and for each forward target its pull request or skip. For a security card, also the public pull requests of the disclosure.',
        'Returns the stage that the card waits for and the next step for each target. It changes nothing.',
      ].join(' '),
      inputSchema: issueInput,
      execute: async (input, context) => statusTool(options, await card(context), input.issue),
    }),
    hotfix_skip_target: createTool({
      id: 'hotfix_skip_target',
      description: [
        'Record on the issue that the factory opens no forward-merge pull request into a target, because the change is empty there after the conflicts are resolved.',
        'A person must confirm the skip on the card before it goes further. Only the session of the card in Forward merge can call it.',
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
        `Release the next patch of a supported line of ${core}: check the version, the tag, the draft release and CHANGELOG.md, make the tag on the head of release/<line>,`,
        'publish the draft release with the notes from CHANGELOG.md, and open the release notes pull request in the documentation repository.',
        'Returns needs-confirmation, with the open hotfix and security pull requests into the line, until the person confirms. Only the session of a release card in Release can call it.',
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
  if (!security) return tools;
  const patchNames = security.config.patchRepositories.map(repositoryName);
  return {
    ...tools,
    hotfix_save_patch: createTool({
      id: 'hotfix_save_patch',
      description: [
        `Keep a change to a public repository that has no private copy (${patchNames.join(', ') || 'none configured'}) as a patch on the security issue, until the disclosure.`,
        'Never push such a change before the disclosure. Give the output of `git format-patch --stdout origin/<base>..HEAD`.',
        'Only the session of a security card in Building or Forward merge can call it. A new patch for the same repository and base replaces the earlier one.',
      ].join(' '),
      inputSchema: issueInput.extend({
        repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/).describe(`The public repository, for example ${patchNames[0] ?? 'opencrvs/opencrvs-countryconfig'}.`),
        base: z.string().min(1).describe('The branch that the change goes into, for example release/2.0.x.'),
        patch: z.string().min(1).describe('The output of git format-patch --stdout.'),
      }),
      execute: async (input, context) => savePatchTool(options, await card(context), input),
    }),
    hotfix_disclose: createTool({
      id: 'hotfix_disclose',
      description: [
        'Start the disclosure of a security fix: record on the security issue that a person moved the card to Disclose, and return the public pull requests to open,',
        `in ${core} from the merged commits of ${repositoryName(security.config.embargo)}, and in the patch repositories from the saved patches. It can run again: it records the disclosure one time.`,
        'Only the session of a security card in Disclose can call it, and only when every pull request in the embargo repository is merged.',
      ].join(' '),
      inputSchema: issueInput,
      execute: async (input, context) => discloseTool(options, await card(context), input),
    }),
  };
}
