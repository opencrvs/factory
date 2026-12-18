/**
 * The GitHub rules of the hotfix board. They replace Factory's default rules
 * for a merged and a closed pull request, but only for the cards on the
 * hotfix board. Every other card keeps the rules that it had.
 *
 * Factory's default rule moves a card to Done when its working pull request
 * merges. A hotfix card has more than one pull request: the original pull
 * request, and then one forward-merge pull request for each newer line and
 * for the final target. These rules read the pull requests of the issue on
 * GitHub, by their branch names, and move the card:
 *
 * - the original pull request merges: to Forward merge, which opens the
 *   forward-merge pull requests,
 * - the last pull request merges: to Done,
 * - every pull request is merged, but the factory skipped a target: to Needs
 *   a person, who confirms the skip,
 * - a person closes a pull request without a merge: to Needs a person.
 *
 * A security card (an issue of the security repository) has its original and
 * forward-merge pull requests in the embargo repository. When the last of
 * them merges, the card goes to Waiting for disclosure, not to Done. After a
 * person moved it to Disclose, it goes to Done when the last public pull
 * request merges.
 *
 * While the card is in Forward merge or Disclose, the rules do not move it:
 * the agent reads the same status when it ends its run.
 */

import { defaultGithubRules, type GithubRuleOverrides } from '@mastra/factory/integrations/github/default-rules';

import type { RejectedIssue } from './issue.ts';
import type { HotfixIssueRef } from './security.ts';
import type { HotfixStatus } from './status.ts';

type Rule = NonNullable<GithubRuleOverrides['pullRequestMerged']>;
type RuleContext = Parameters<Rule>[0];
type RuleDecision = Awaited<ReturnType<Rule>>;

export interface HotfixRulesOptions {
  /** The key of the hotfix board. */
  boardKey: string;
  /** The phase keys that the rules move cards to and from. */
  phases: { forwardMerge: string; merging: string; needsPerson: string; done: string; canceled: string; disclosureWait: string; disclose: string };
  /** The issue of a card: in the repository of the release lines, or in the security repository. Null for every other card. */
  issueOf: (item: { url: string | null } | undefined) => HotfixIssueRef | null;
  /** Reads the hotfix of an issue on GitHub. */
  status: (issue: HotfixIssueRef) => Promise<HotfixStatus | RejectedIssue>;
  /** False while the configuration is not checked or is incorrect. Then every card keeps the other rules. Default: true. */
  enabled?: () => boolean;
}

/** The pull request of a GitHub event. */
export interface EventPullRequest {
  number: number;
  /** `owner/repo`. */
  repository: string;
  /** The head branch. */
  head: string;
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** True when the pull request is a pull request of the hotfix: of a target in its code repository, or of its disclosure. */
export function ownsPullRequest(status: HotfixStatus, pull: EventPullRequest): boolean {
  if (sameName(pull.repository, status.codeRepository) && [status.original, ...status.forward].some(target => target.head === pull.head)) return true;
  return (status.disclosure?.targets ?? []).some(target => sameName(target.repository, pull.repository) && target.head === pull.head);
}

/**
 * Where a hotfix card goes after a pull request of the issue merged or closed.
 * Null when it stays. `pull` is null when no event started the check (see
 * sweep.ts): then the merge of the original pull request moves nothing.
 */
export function hotfixMove(status: HotfixStatus, pull: EventPullRequest | null, phase: string | undefined, phases: HotfixRulesOptions['phases']): { stage: string; text: string } | null {
  if (!phase || [phases.done, phases.canceled, phases.forwardMerge, phases.disclose].includes(phase)) return null;
  const name = (repository: string) => (status.embargo ? repository : '');
  const closed = [
    ...[status.original, ...status.forward].filter(target => target.pullRequest?.state === 'closed').map(target => ({ repository: status.codeRepository, base: target.base, number: target.pullRequest!.number })),
    ...(status.disclosure?.targets ?? []).filter(target => target.pullRequest?.state === 'closed').map(target => ({ repository: target.repository, base: target.base, number: target.pullRequest!.number })),
  ];
  if (closed.length > 0) {
    if (phase === phases.needsPerson) return null;
    return {
      stage: phases.needsPerson,
      text: `Pull request ${closed.map(target => `${name(target.repository)}#${target.number} into ${target.base}`).join(', ')} was closed without a merge, so the fix does not reach every target. A person decides what happens next.`,
    };
  }
  const original = status.original.pullRequest;
  if (pull && original?.state === 'merged' && original.number === pull.number && sameName(pull.repository, status.codeRepository)) {
    // A card that waits for merges or for the disclosure already had its forward merge: GitHub sent the event again.
    if (phase === phases.merging || phase === phases.disclosureWait) return null;
    return { stage: phases.forwardMerge, text: `The original pull request ${name(status.codeRepository)}#${original.number} into ${status.original.base} merged. The factory now opens the forward-merge pull requests.` };
  }
  if (status.stage === 'disclosure-wait') {
    if (phase === phases.disclosureWait) return null;
    return {
      stage: phases.disclosureWait,
      text: `Every pull request of the security fix in ${status.codeRepository} is merged. When people are ready to release, a person moves the card to Disclose, and the factory opens the public pull requests.`,
    };
  }
  if (status.stage === 'all-merged') {
    const text = status.embargo
      ? 'Every public pull request of the security fix is merged. Release the lines, and then publish the security advisory.'
      : `Every pull request of the hotfix is merged, the one into ${status.forward[status.forward.length - 1]?.base ?? 'the final target'} too.`;
    return { stage: phases.done, text };
  }
  if (status.stage === 'confirm-skip' && phase !== phases.needsPerson) {
    const skipped = status.forward.filter(target => target.skipped).map(target => `${target.target} (${target.skipped})`);
    const next = status.embargo ? 'move the card to Disclose when people are ready to release' : 'move the card to Done';
    return {
      stage: phases.needsPerson,
      text: `Every pull request is merged, but the factory opened no pull request into ${skipped.join(', ')}. Confirm that the fix is not needed there, and then ${next}.`,
    };
  }
  return null;
}

/**
 * The rules for GithubIntegration. `base` holds the other rule overrides of
 * the deployment: the hotfix rules call them for the cards on other boards,
 * and Factory's default rules when they do not set the event.
 */
export function hotfixGithubRules(options: HotfixRulesOptions, base: GithubRuleOverrides = {}): GithubRuleOverrides {
  const fallback = (event: 'pullRequestMerged' | 'pullRequestClosed'): Rule | null | undefined => (event in base ? base[event] : defaultGithubRules[event]);

  const decide = async (event: 'pullRequestMerged' | 'pullRequestClosed', context: RuleContext): Promise<RuleDecision> => {
    const other = fallback(event);
    if (context.board !== options.boardKey || options.enabled?.() === false) return other ? other(context) : undefined;
    const issue = options.issueOf(context.item);
    const pullRequest = context.pullRequest;
    if (!issue || !pullRequest) return undefined;
    // A pull request that is not a branch of the issue moves nothing on the hotfix board.
    const prefixes = [`hotfix/${issue.number}-`, ...(issue.security ? [`security/${issue.number}-`] : [])];
    if (!prefixes.some(prefix => pullRequest.headBranch.startsWith(prefix))) return undefined;
    let status: HotfixStatus | RejectedIssue;
    try {
      status = await options.status(issue);
    } catch (error) {
      console.warn(`[hotfix] Could not read the pull requests of issue #${issue.number}, so the card stays where it is: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
    if (!('stage' in status)) return undefined;
    const pull = { number: pullRequest.number, repository: context.repository.fullName, head: pullRequest.headBranch };
    if (!ownsPullRequest(status, pull)) return undefined;
    const move = hotfixMove(status, pull, context.item?.stages[0], options.phases);
    if (!move) return undefined;
    return {
      type: 'transition',
      idempotencyKey: `${context.ingress.id}:hotfix-${move.stage}`,
      board: options.boardKey,
      stage: move.stage,
      message: { text: move.text },
    };
  };

  return {
    ...base,
    pullRequestMerged: context => decide('pullRequestMerged', context),
    pullRequestClosed: context => decide('pullRequestClosed', context),
  };
}
