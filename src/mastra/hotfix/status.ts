import type { HotfixConfig } from './config.ts';
import { checkIssue, type AcceptedIssue, type HotfixTarget, type RejectedIssue } from './issue.ts';

export type PullState = 'open' | 'closed' | 'merged';

export interface HotfixPullRequest {
  number: number;
  url: string;
  state: PullState;
  base: string;
  head: string;
  title: string;
  /** The commit that the merge added to the base branch. Null until the pull request merges. */
  mergeCommitSha: string | null;
}

/** How to carry the original commit to a target with `git cherry-pick -x`. */
export interface CherryPick {
  /** How the original pull request was merged. */
  method: 'squash' | 'merge' | 'rebase';
  /** The commits to cherry-pick, oldest first. */
  commits: string[];
  /** Cherry-pick with `-m 1`: the commit is a merge commit. */
  mainline: boolean;
}

export interface TargetStatus extends HotfixTarget {
  /** The pull request from `head` into `base`: an open one first, then a merged one, then the newest closed one. */
  pullRequest: HotfixPullRequest | null;
  /** The reason why the factory opened no pull request for this target, from its comment on the issue. Null when it did not skip it. */
  skipped: string | null;
}

/** What the card waits for. */
export type HotfixStage =
  /** The original pull request is not open yet. */
  | 'building'
  /** The original pull request is open. */
  | 'original-open'
  /** The original pull request is merged, and a forward-merge pull request is not open yet. */
  | 'forward-missing'
  /** Each target has a pull request or a skip, and some pull requests are still open. */
  | 'forward-open'
  /** A person closed one of the pull requests without a merge. */
  | 'closed-unmerged'
  /** Every pull request is merged, but the factory skipped a target. A person confirms the skip. */
  | 'confirm-skip'
  /** Security mode: every pull request in the embargo repository is merged. A person starts the disclosure. */
  | 'disclosure-wait'
  /** Security mode: the disclosure started, and a public pull request is not open yet or not merged yet. */
  | 'disclosure-open'
  /** Every pull request is merged, the pull request into the final target too. In the security mode, every public pull request too. */
  | 'all-merged';

/** A public pull request of the disclosure of a security fix. */
export interface DisclosureTarget {
  /** The public repository, as `owner/repo`. */
  repository: string;
  /** The line or the final target, for example `2.0.x` or `develop`, or the base branch of a patch. */
  target: string;
  base: string;
  /** `security/<issue>-<base without dots>`, for example `security/137-20x`. */
  head: string;
  pullRequest: HotfixPullRequest | null;
  /** The target is a patch that the factory kept on the security issue, not a pull request of the embargo repository. */
  patch: boolean;
}

export interface DisclosureStatus {
  /** A person moved the card to Disclose, and the factory recorded it on the security issue. */
  started: boolean;
  targets: DisclosureTarget[];
}

export interface HotfixStatus {
  issue: number;
  line: string;
  security: boolean;
  /** The issue is in the security repository: its original and forward-merge pull requests are in the embargo repository. */
  embargo: boolean;
  /** The repository of the original and forward-merge pull requests, as `owner/repo`. */
  codeRepository: string;
  original: TargetStatus & { cherryPick: CherryPick | null };
  forward: TargetStatus[];
  /** The public pull requests of a security fix. Null for an issue that is not in the security repository. */
  disclosure: DisclosureStatus | null;
  stage: HotfixStage;
}

/** What the status reads on GitHub, in the repository of the release lines. */
export interface StatusGithub {
  /** Null when the issue does not exist or is a pull request. */
  getIssue(number: number): Promise<{ number: number; labels: string[]; body: string | null } | null>;
  /** The comments of the Factory GitHub App on the issue. Comments of other people do not count. */
  factoryComments(issue: number): Promise<string[]>;
  /** Every pull request from the branch `head`, in any state. */
  pullRequestsFrom(head: string): Promise<HotfixPullRequest[]>;
  /** The commits of a pull request, oldest first, with their messages. */
  pullRequestCommits(number: number): Promise<Array<{ sha: string; message: string }>>;
  getCommit(sha: string): Promise<{ sha: string; message: string; parents: string[] }>;
}

/** The marker of the comment that tells why the factory opened no pull request for a target. */
export function skipMarker(target: string): string {
  return `<!-- opencrvs-factory:hotfix-skip target=${target} -->`;
}

/** The comment that tells why the factory opened no pull request for a target. */
export function skipComment(target: string, reason: string): string {
  return [
    skipMarker(target),
    `The factory opened no forward-merge pull request into ${target}: ${reason}`,
    '',
    'A person must confirm this on the card. When the other pull requests are merged, the card goes to "Needs a person". Move it to Done when you agree.',
  ].join('\n');
}

const SKIP = /<!-- opencrvs-factory:hotfix-skip target=([^\s>]+) -->\n(?:The factory opened no forward-merge pull request into \S+: )?([\s\S]*?)(?:\n\nA person must confirm|$)/;

/** The reasons of the skip comments, by target. A later comment for the same target wins. */
export function skippedTargets(comments: readonly string[]): Map<string, string> {
  const skipped = new Map<string, string>();
  for (const body of comments) {
    const match = SKIP.exec(body);
    if (match?.[1]) skipped.set(match[1], match[2]?.trim() || 'No reason given.');
  }
  return skipped;
}

/** The pull request that counts for a branch: an open one first, then a merged one, then the newest closed one. */
export function currentPullRequest(pulls: readonly HotfixPullRequest[], base: string): HotfixPullRequest | null {
  const into = pulls.filter(pull => pull.base === base);
  return (
    into.find(pull => pull.state === 'open') ??
    into.find(pull => pull.state === 'merged') ??
    [...into].sort((a, b) => b.number - a.number).find(pull => pull.state === 'closed') ??
    null
  );
}

/**
 * Finds how the original pull request was merged, and which commits carry
 * it to the other targets:
 * - a merge commit (two parents): that commit, with `-m 1`,
 * - a squash merge (one commit): that commit,
 * - a rebase merge: the commits that the merge added, oldest first. They
 *   have the same messages as the commits of the pull request.
 */
export async function findCherryPick(github: Pick<StatusGithub, 'pullRequestCommits' | 'getCommit'>, pull: HotfixPullRequest): Promise<CherryPick | null> {
  if (pull.state !== 'merged' || !pull.mergeCommitSha) return null;
  const merged = await github.getCommit(pull.mergeCommitSha);
  if (merged.parents.length > 1) return { method: 'merge', commits: [merged.sha], mainline: true };
  const commits = await github.pullRequestCommits(pull.number);
  if (commits.length <= 1) return { method: 'squash', commits: [merged.sha], mainline: false };
  // A rebase merge adds one commit for each commit of the pull request, with the same message.
  // Walk back from the merge commit, and stop at the first commit that does not match.
  const squash: CherryPick = { method: 'squash', commits: [merged.sha], mainline: false };
  const added: Array<{ sha: string; message: string; parents: string[] }> = [];
  let next: { sha: string; message: string; parents: string[] } = merged;
  for (let index = commits.length - 1; index >= 0; index--) {
    if (next.parents.length !== 1 || next.message.trim() !== commits[index]!.message.trim()) return squash;
    added.unshift(next);
    if (index > 0) next = await github.getCommit(next.parents[0]!);
  }
  return { method: 'rebase', commits: added.map(commit => commit.sha), mainline: false };
}

/** What the card waits for, from the pull requests of its targets. */
export function stageOf(original: TargetStatus, forward: readonly TargetStatus[]): HotfixStage {
  const all = [original, ...forward];
  if (all.some(target => target.pullRequest?.state === 'closed')) return 'closed-unmerged';
  if (!original.pullRequest) return 'building';
  if (original.pullRequest.state === 'open') return 'original-open';
  if (forward.some(target => !target.pullRequest && !target.skipped)) return 'forward-missing';
  if (forward.some(target => target.pullRequest?.state === 'open')) return 'forward-open';
  if (forward.some(target => target.skipped && target.pullRequest?.state !== 'merged')) return 'confirm-skip';
  return 'all-merged';
}

/**
 * Reads the hotfix of an issue on GitHub: the original pull request, how it
 * was merged, and the pull request or skip of each forward target. Returns
 * the rejection when the issue is not a correct hotfix issue.
 */
export async function readHotfixStatus(config: HotfixConfig, github: StatusGithub, number: number): Promise<HotfixStatus | RejectedIssue> {
  const issue = await github.getIssue(number);
  if (!issue) return { ok: false, issue: number, code: 'no-version', reason: `There is no issue #${number} in ${config.repository.owner}/${config.repository.repo}.` };
  const check = checkIssue(config, issue);
  if (!check.ok) return check;
  return statusOf(github, check);
}

/** Reads the pull requests of an accepted issue. */
export async function statusOf(github: StatusGithub, check: AcceptedIssue): Promise<HotfixStatus> {
  const skipped = skippedTargets(await github.factoryComments(check.issue));
  const target = async (entry: HotfixTarget): Promise<TargetStatus> => ({
    ...entry,
    pullRequest: currentPullRequest(await github.pullRequestsFrom(entry.head), entry.base),
    skipped: skipped.get(entry.target) ?? null,
  });
  const original = await target(check.original);
  const forward = await Promise.all(check.forward.map(target));
  const cherryPick = original.pullRequest ? await findCherryPick(github, original.pullRequest) : null;
  return {
    issue: check.issue,
    line: check.line,
    security: check.security,
    embargo: check.embargo,
    codeRepository: check.codeRepository,
    original: { ...original, skipped: null, cherryPick },
    forward,
    disclosure: null,
    stage: stageOf(original, forward),
  };
}
