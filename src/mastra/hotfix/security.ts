/**
 * The security mode of the hotfix board.
 *
 * A hotfix issue in the security repository (opencrvs/security) is a
 * vulnerability that is not public yet. The factory does the whole hotfix in
 * the private embargo repository (opencrvs/opencrvs-embargo): the original
 * pull request into `release/<line>` and the forward-merge pull requests, as
 * for a public hotfix. The release branches and `develop` of the embargo
 * repository are copies of the same branches in opencrvs-core. Before the
 * factory makes a branch, it replaces the embargo branch with the public one
 * when the embargo branch does not have its head, unless the embargo branch
 * has a fix that is not public yet. Then it merges the public branch into the
 * embargo branch. When that merge has conflicts, the agent resolves them in a
 * sync pull request (`sync/<issue>-...`), which a person reviews and merges.
 *
 * A change to a public repository that has no private copy, such as
 * opencrvs-countryconfig, stays on the security issue as a patch.
 *
 * When every embargo pull request is merged, the card waits for the
 * disclosure. A person moves it to Disclose when people are ready to release.
 * Then the factory opens the same changes as pull requests in the public
 * repositories, from `security/<issue>-<base without dots>`. The card goes to
 * Done when people merged every public pull request. The factory never merges
 * a pull request and never publishes the security advisory.
 */

import { repositoryName, sameRepository, type HotfixConfig, type RepositoryRef, type SecurityConfig } from './config.ts';
import type { HotfixGithub } from './github.ts';
import { checkIssue, type IssueCheck, type RejectedIssue } from './issue.ts';
import { currentPullRequest, statusOf, type DisclosureStatus, type DisclosureTarget, type HotfixStage, type HotfixStatus, type StatusGithub } from './status.ts';

/** The GitHub clients of the security mode. */
export interface SecuritySites {
  /** The security mode, with only the patch repositories that the factory can read. */
  config: SecurityConfig;
  /** The repository of the security issues. */
  issues: HotfixGithub;
  /** The embargo repository. */
  embargo: HotfixGithub;
  /** The client of a patch repository (`owner/repo`), or null when it is not a patch repository. */
  patch(repository: string): HotfixGithub | null;
}

/** The issue of a hotfix card, and whether it is in the security repository. */
export interface HotfixIssueRef {
  number: number;
  security: boolean;
}

const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/;

/**
 * The issue of a card from its URL: an issue of the repository of the release
 * lines, or, in the security mode, an issue of the security repository. Null
 * for every other URL.
 */
export function issueRefOf(url: string | null | undefined, config: HotfixConfig, security: SecurityConfig | null | undefined): HotfixIssueRef | null {
  const match = ISSUE_URL.exec(url ?? '');
  if (!match) return null;
  if (sameRepository(config.repository, match[1]!)) return { number: Number(match[2]), security: false };
  if (security && sameRepository(security.issues, match[1]!)) return { number: Number(match[2]), security: true };
  return null;
}

/** Reads the issue and its comments in one repository, and the pull requests in another. */
export function splitGithub(issues: StatusGithub, code: StatusGithub): StatusGithub {
  return {
    getIssue: number => issues.getIssue(number),
    factoryComments: issue => issues.factoryComments(issue),
    pullRequestsFrom: head => code.pullRequestsFrom(head),
    pullRequestCommits: number => code.pullRequestCommits(number),
    getCommit: sha => code.getCommit(sha),
  };
}

/** Checks an issue of the security repository: the same check, but every pull request goes into the embargo repository. */
export function checkSecurityIssue(config: HotfixConfig, security: SecurityConfig, issue: { number: number; labels: readonly string[]; body?: string | null }): IssueCheck {
  const check = checkIssue(config, issue);
  if (!check.ok) return check;
  return { ...check, security: true, embargo: true, codeRepository: repositoryName(security.embargo) };
}

/** A base branch in a branch name: `release/2.0.x` → `20x`, `develop` → `develop`. */
function baseName(base: string): string {
  const line = /^release\/(\d+\.\d+\.x)$/.exec(base)?.[1];
  return (line ?? base).replace(/[^A-Za-z0-9.-]+/g, '-').replaceAll('.', '');
}

/** The branch of a public pull request of the disclosure: `security/137-20x`, `security/137-develop`. */
export function disclosureBranch(issue: number, base: string): string {
  return `security/${issue}-${baseName(base)}`;
}

/**
 * The branch of a sync pull request: `sync/24-develop-81456526`. When the
 * merge of the public branch into an embargo branch has conflicts, the agent
 * resolves them, and pushes the merge to this branch instead of the embargo
 * branch. A person reviews and merges its pull request. The name has the
 * issue of the card, so that the GitHub rules find the card, and the public
 * head, so that each sync has a new branch. It does not start with
 * `hotfix/`: a sync is not a fix (see `undisclosedFixes()`).
 */
export function syncBranch(issue: number, base: string, coreHead: string): string {
  return `sync/${issue}-${baseName(base)}-${coreHead.slice(0, 8)}`;
}

const SYNC_BRANCH = /^sync\/(\d+)-/;

/** The issue of a sync branch, or null when the branch is not a sync branch. */
export function syncIssue(head: string): number | null {
  const issue = SYNC_BRANCH.exec(head)?.[1];
  return issue ? Number(issue) : null;
}

/** The marker of the comment that records that a person started the disclosure. */
export const DISCLOSED_MARKER = '<!-- opencrvs-factory:hotfix-disclosed -->';

/** The comment that records that a person started the disclosure. */
export function disclosedComment(targets: readonly Pick<DisclosureTarget, 'repository' | 'base'>[]): string {
  return [
    DISCLOSED_MARKER,
    'A person moved the card to Disclose. The factory now opens the pull requests of the fix in the public repositories:',
    '',
    ...targets.map(target => `- ${target.repository}, into \`${target.base}\``),
    '',
    'People review and merge them. Then release the lines and publish the security advisory.',
  ].join('\n');
}

/** A change to a public repository with no private copy, kept on the security issue until the disclosure. */
export interface SavedPatch {
  /** `owner/repo`. */
  repository: string;
  base: string;
  /** The output of `git format-patch --stdout`. */
  patch: string;
}

/** The marker of a patch comment. */
export function patchMarker(repository: string, base: string): string {
  return `<!-- opencrvs-factory:hotfix-patch repository=${repository} base=${base} -->`;
}

/** The comment that keeps a patch on the security issue. The fence is longer than every run of backticks in the patch. */
export function patchComment(repository: string, base: string, patch: string): string {
  const longest = Math.max(2, ...[...patch.matchAll(/`+/g)].map(match => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return [
    patchMarker(repository, base),
    `The factory keeps this change to ${repository} (\`${base}\`) here until the disclosure. Then it opens the pull request. Do not push it to the public repository before.`,
    '',
    `${fence}diff`,
    patch.replace(/\s+$/, ''),
    fence,
  ].join('\n');
}

const PATCH = /<!-- opencrvs-factory:hotfix-patch repository=([\w.-]+\/[\w.-]+) base=(\S+?) -->/;

/** The patches on the security issue. A later comment for the same repository and base wins. */
export function savedPatches(comments: readonly string[]): SavedPatch[] {
  const patches = new Map<string, SavedPatch>();
  for (const body of comments) {
    const marker = PATCH.exec(body);
    if (!marker) continue;
    const lines = body.slice(marker.index + marker[0].length).split('\n');
    const open = lines.findIndex(line => /^`{3,}diff$/.test(line));
    if (open < 0) continue;
    const fence = lines[open]!.slice(0, -'diff'.length);
    const close = lines.findIndex((line, index) => index > open && line === fence);
    if (close < 0) continue;
    const patch = `${lines.slice(open + 1, close).join('\n')}\n`;
    patches.set(`${marker[1]!.toLowerCase()} ${marker[2]}`, { repository: marker[1]!, base: marker[2]!, patch });
  }
  return [...patches.values()];
}

/**
 * The public pull requests of a disclosure: one into the repository of the
 * release lines for each target that is not skipped, and one for each patch.
 */
export function disclosurePlan(config: HotfixConfig, status: Pick<HotfixStatus, 'issue' | 'original' | 'forward'>, patches: readonly SavedPatch[]): Array<Omit<DisclosureTarget, 'pullRequest'>> {
  const core = repositoryName(config.repository);
  return [
    ...[status.original, ...status.forward]
      .filter(target => !target.skipped)
      .map(target => ({ repository: core, target: target.target, base: target.base, head: disclosureBranch(status.issue, target.base), patch: false })),
    ...patches.map(patch => ({ repository: patch.repository, target: patch.base, base: patch.base, head: disclosureBranch(status.issue, patch.base), patch: true })),
  ];
}

/**
 * What a security card waits for. Until the disclosure starts, it is the
 * stage of the embargo pull requests, and `disclosure-wait` when they are all
 * merged. A person who moves the card to Disclose also confirms a skipped
 * target. Then the public pull requests decide.
 */
export function securityStage(embargoStage: HotfixStage, disclosure: DisclosureStatus): HotfixStage {
  if (!disclosure.started) return embargoStage === 'all-merged' ? 'disclosure-wait' : embargoStage;
  if (embargoStage !== 'all-merged' && embargoStage !== 'confirm-skip') return embargoStage;
  if (disclosure.targets.some(target => target.pullRequest?.state === 'closed')) return 'closed-unmerged';
  if (disclosure.targets.some(target => target.pullRequest?.state !== 'merged')) return 'disclosure-open';
  return 'all-merged';
}

/**
 * Reads the hotfix of an issue of the security repository: the pull requests
 * in the embargo repository, and the public pull requests of the disclosure.
 * Returns the rejection when the issue is not a correct hotfix issue.
 */
export async function readSecurityStatus(config: HotfixConfig, core: Pick<HotfixGithub, 'pullRequestsFrom'>, sites: SecuritySites, number: number): Promise<HotfixStatus | RejectedIssue> {
  const issue = await sites.issues.getIssue(number);
  if (!issue) return { ok: false, issue: number, code: 'no-version', reason: `There is no issue #${number} in ${repositoryName(sites.config.issues)}.` };
  const check = checkSecurityIssue(config, sites.config, issue);
  if (!check.ok) return check;
  const status = await statusOf(splitGithub(sites.issues, sites.embargo), check);
  const comments = await sites.issues.factoryComments(number);
  const patches = savedPatches(comments).filter(patch => sites.patch(patch.repository));
  const targets = await Promise.all(
    disclosurePlan(config, status, patches).map(async target => {
      const github = target.patch ? sites.patch(target.repository) : core;
      const pulls = github ? await github.pullRequestsFrom(target.head) : [];
      return { ...target, pullRequest: currentPullRequest(pulls, target.base) };
    }),
  );
  const disclosure: DisclosureStatus = { started: comments.some(body => body.includes(DISCLOSED_MARKER)), targets };
  return { ...status, disclosure, stage: securityStage(status.stage, disclosure) };
}

/** A fix that the factory merged into an embargo branch, and whose public pull request into the same branch is not merged yet. */
export interface UndisclosedFix {
  /** The pull request in the embargo repository. */
  number: number;
  /** The security issue. */
  issue: number;
  head: string;
}

/**
 * Whether the embargo branch of a line has the head of the same branch in the
 * repository of the release lines, and the command that brings it there:
 * `sync-needed` replaces the embargo branch with the public one, and
 * `merge-needed` merges the public branch into it, because the embargo branch
 * has fixes that are not public yet. When that merge has conflicts, the agent
 * resolves them on `syncBranch` and opens a pull request into the embargo
 * branch. `sync-pull-request` waits for such a pull request.
 */
export type LineSync =
  | { status: 'up-to-date'; base: string; embargoHead: string }
  | { status: 'sync-needed'; base: string; coreHead: string; embargoHead: string; command: string; message: string }
  | { status: 'merge-needed'; base: string; coreHead: string; embargoHead: string; undisclosed: UndisclosedFix[]; command: string; syncBranch: string; message: string }
  | { status: 'sync-pull-request'; base: string; pullRequest: { number: number; url: string; head: string }; message: string }
  | { status: 'failed'; base: string; message: string };

/**
 * The command that makes the embargo branch `base` the same as `base` in the
 * repository of the release lines. Run it in the checkout of the embargo
 * repository. The branches of the embargo repository are copies of the public
 * branches, so the push replaces the branch. The lease names the head that
 * the check read: GitHub refuses the push when the branch moved since then.
 */
export function syncCommand(core: RepositoryRef, base: string, embargoHead: string): string {
  return [
    `git fetch https://github.com/${repositoryName(core)}.git +refs/heads/${base}:refs/remotes/core/${base}`,
    `git push --force-with-lease=refs/heads/${base}:${embargoHead} origin refs/remotes/core/${base}:refs/heads/${base}`,
  ].join(' && ');
}

/**
 * The command that brings the head of `base` in the repository of the
 * release lines into the embargo branch `base`, and keeps the fixes on it
 * that are not public yet. Run it in the checkout of the embargo repository,
 * with no local changes. It merges the public branch into the embargo head
 * that the check read, and pushes the merge commit without force: GitHub
 * refuses the push when the branch moved since the check. When the merge has
 * conflicts, the command stops before the push.
 *
 * The merge commit is never disclosed: the disclosure takes only the changes
 * of the merged pull requests of the embargo repository, as one new commit.
 * The same is true for the merge of a sync pull request.
 */
export function mergeCommand(core: RepositoryRef, base: string, embargoHead: string): string {
  const coreName = repositoryName(core);
  return [
    `git fetch https://github.com/${coreName}.git +refs/heads/${base}:refs/remotes/core/${base}`,
    `git fetch origin +refs/heads/${base}:refs/remotes/origin/${base}`,
    `git checkout --detach ${embargoHead}`,
    `git merge --no-ff --no-edit -m "Merge ${base} of ${coreName}" refs/remotes/core/${base}`,
    `git push origin HEAD:refs/heads/${base}`,
  ].join(' && ');
}

const FACTORY_HEAD = /^hotfix\/(\d+)-/;

/**
 * The fixes that the factory merged into the embargo branch `base`, and whose
 * public pull request into `base` (from `security/<issue>-...`) is not merged
 * yet. A forced update of the branch would remove them from it.
 */
export async function undisclosedFixes(core: Pick<HotfixGithub, 'pullRequestsFrom'>, embargo: Pick<HotfixGithub, 'mergedPullRequestsInto'>, base: string): Promise<UndisclosedFix[]> {
  const undisclosed: UndisclosedFix[] = [];
  for (const pull of await embargo.mergedPullRequestsInto(base)) {
    const issue = pull.factory ? FACTORY_HEAD.exec(pull.head)?.[1] : undefined;
    if (!issue) continue;
    const disclosed = (await core.pullRequestsFrom(disclosureBranch(Number(issue), base))).some(entry => entry.base === base && entry.state === 'merged');
    if (!disclosed) undisclosed.push({ number: pull.number, issue: Number(issue), head: pull.head });
  }
  return undisclosed;
}

/**
 * Checks that the embargo branch `base` has the head of `base` in the
 * repository of the release lines, before the factory makes a branch for
 * `issue`. When it does not, returns the command that replaces the embargo
 * branch with the public one. When the embargo branch has a fix of the
 * factory that is not public yet, the replacement would remove it, so the
 * command merges the public branch into the embargo branch instead.
 *
 * When that merge has conflicts, the agent does not push it to `base`. It
 * resolves the conflicts, pushes the merge to the sync branch of the issue
 * and opens a pull request into `base`, so that a person reviews the
 * resolution. While a sync pull request into `base` is open, the factory
 * makes no branch from `base`.
 */
export async function embargoLineSync(
  config: HotfixConfig,
  core: Pick<HotfixGithub, 'branchHead' | 'pullRequestsFrom'>,
  sites: Pick<SecuritySites, 'config' | 'embargo'>,
  base: string,
  issue: number,
): Promise<LineSync> {
  const embargoName = repositoryName(sites.config.embargo);
  const coreName = repositoryName(config.repository);
  let coreHead: string;
  let embargoHead: string;
  try {
    coreHead = await core.branchHead(base);
  } catch (error) {
    return { status: 'failed', base, message: `Could not read ${base} in ${coreName}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    embargoHead = await sites.embargo.branchHead(base);
  } catch (error) {
    return { status: 'failed', base, message: `Could not read ${base} in ${embargoName}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const relation = await sites.embargo.compare(coreHead, embargoHead);
  if (relation === 'identical' || relation === 'ahead') return { status: 'up-to-date', base, embargoHead };
  const undisclosed = await undisclosedFixes(core, sites.embargo, base);
  if (undisclosed.length > 0) {
    const open = (await sites.embargo.openPullRequestsInto(base)).find(pull => syncIssue(pull.head) !== null);
    if (open) {
      const owner = syncIssue(open.head);
      const after =
        owner === issue
          ? 'When a person merges it, the card goes back on its own.'
          : `It is the sync pull request of ${repositoryName(sites.config.issues)}#${owner}. When a person merges it, a person moves this card back.`;
      return {
        status: 'sync-pull-request',
        base,
        pullRequest: open,
        message: [
          `The sync pull request #${open.number} (${open.url}) brings ${base} of ${coreName} into ${base} of ${embargoName}. A person must review and merge it first.`,
          `Do not merge, make no branch for this target, and open no second sync pull request. Report the outcome that goes to a person, with the link of #${open.number}.`,
          after,
        ].join(' '),
      };
    }
    const branch = syncBranch(issue, base, coreHead);
    const own = (await sites.embargo.pullRequestsFrom(branch)).find(pull => pull.base === base);
    if (own?.state === 'closed') {
      return {
        status: 'sync-pull-request',
        base,
        pullRequest: own,
        message: `A person closed the sync pull request #${own.number} (${own.url}) without a merge. Do not open it again. Report the outcome that goes to a person: a person brings ${base} of ${coreName} into ${base} of ${embargoName}.`,
      };
    }
    if (own?.state === 'merged') {
      return {
        status: 'failed',
        base,
        message: `The sync pull request #${own.number} (${own.url}) is merged, but ${base} in ${embargoName} still does not have ${coreHead.slice(0, 8)} of ${coreName}: it was merged with a squash or a rebase, not with a merge commit. Report the outcome to a person: a person merges ${base} of ${coreName} into ${base} of ${embargoName} with a merge commit.`,
      };
    }
    const fixes = undisclosed.map(fix => `#${fix.number} (${repositoryName(sites.config.issues)}#${fix.issue})`).join(', ');
    return {
      status: 'merge-needed',
      base,
      coreHead,
      embargoHead,
      undisclosed,
      command: mergeCommand(config.repository, base, embargoHead),
      syncBranch: branch,
      message: [
        `${base} in ${embargoName} does not have the head of ${base} in ${coreName} (${coreHead.slice(0, 8)}), and it has fixes that are not public yet: ${fixes}.`,
        `Replacing the branch would remove them, so merge ${base} of ${coreName} into it instead.`,
        `In the checkout of ${embargoName}, with no local changes, run the command. It merges the public branch into the head that the check read, and pushes the merge commit without force: GitHub refuses the push when the branch moved since the check.`,
        'When the push succeeds, call hotfix_prepare_branch again.',
        `If the merge stops with conflicts, never push the merge to ${base}. Resolve the conflicts: keep the changes of ${coreName}, and keep each fix that is not public yet. Then run \`git commit --no-edit\` and \`git push origin HEAD:refs/heads/${branch}\`,`,
        `and open a pull request from ${branch} into ${base} in ${embargoName}, which a person reviews. Make no branch for this target, and report the outcome that goes to a person. When a person merges the pull request, the card goes back on its own.`,
        'If a push fails, report the outcome to a person.',
      ].join(' '),
    };
  }
  return {
    status: 'sync-needed',
    base,
    coreHead,
    embargoHead,
    command: syncCommand(config.repository, base, embargoHead),
    message: [
      `${base} in ${embargoName} does not have the head of ${base} in ${coreName} (${coreHead.slice(0, 8)}). Make it the same first.`,
      `In the checkout of ${embargoName}, run the command. It replaces ${base} of ${embargoName} with ${base} of ${coreName}. Use exactly this command: its lease makes GitHub refuse the push when the branch moved since the check.`,
      'If the push fails, report the outcome to a person. Do not force-push in any other way.',
      'Then call hotfix_prepare_branch again.',
    ].join(' '),
  };
}
