import { branchOf, parseVersion, pinFiles, releasePullRequestBranch, type ReleaseConfig } from './config.ts';
import type { BranchPullRequest, ReleaseBoardGithub } from './github.ts';

/**
 * Where the release pull request of a version is. The factory opens it from
 * `release-pr/X.Y.Z` into `release/X.Y.x` (see pull-request.ts), so that people
 * review the changelog and the changes of the release before the go.
 */
export interface ReleasePullRequestState {
  /** The branch of the release pull request, `release-pr/X.Y.Z`. */
  branch: string;
  /** The open release pull request, or null. */
  open: BranchPullRequest | null;
  /** The newest merged release pull request, or null. */
  merged: BranchPullRequest | null;
  /** The files that changed on release/X.Y.x after the merge, other than the pin of the toolkit. */
  changedAfterMerge: string[];
  /**
   * A release pull request is merged, none is open, and release/X.Y.x changed
   * after the merge only with the pin of the toolkit. Then the head of the
   * branch is what people reviewed.
   */
  reviewed: boolean;
  /** Why the head of the branch is not reviewed, or null. */
  problem: string | null;
}

/** Reads the release pull requests of a version and whether people reviewed the head of release/X.Y.x. It changes nothing. */
export async function readReleasePullRequest(config: ReleaseConfig, github: ReleaseBoardGithub, version: string, head: string | null): Promise<ReleasePullRequestState> {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`${version} is not a release version X.Y.Z.`);
  const base = branchOf(parsed);
  const branch = releasePullRequestBranch(version);
  const pulls = await github.pullRequestsFrom(branch, base);
  const open = pulls.find(pull => pull.state === 'open') ?? null;
  const merged = pulls.find(pull => pull.state === 'merged') ?? null;
  const state: ReleasePullRequestState = { branch, open, merged, changedAfterMerge: [], reviewed: false, problem: null };

  if (open) return { ...state, problem: `The release pull request #${open.number} (${open.url}) is open. People review it and merge it.` };
  if (!merged?.mergeCommit) return { ...state, problem: `No release pull request of ${version} is merged into ${base}. The stage Release pull request opens it.` };
  if (!head) return { ...state, problem: `The branch ${base} does not exist.` };
  const comparison = await github.compare(merged.mergeCommit, head);
  if (comparison.status === 'behind' || comparison.status === 'diverged') {
    return { ...state, problem: `${base} does not have the merge of the release pull request #${merged.number}. Move the card to Release pull request: the factory opens a new one.` };
  }
  const allowed = new Set(pinFiles(config));
  const changedAfterMerge = comparison.files.filter(file => !allowed.has(file));
  if (changedAfterMerge.length > 0) {
    return {
      ...state,
      changedAfterMerge,
      problem: `${base} changed after the release pull request #${merged.number} merged (${changedAfterMerge.join(', ')}). People did not review these changes in it. Move the card to Release pull request: the factory opens a new one.`,
    };
  }
  return { ...state, reviewed: true };
}
