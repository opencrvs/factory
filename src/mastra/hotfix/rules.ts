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
 * While the card is in Forward merge, the rules do not move it: the agent
 * reads the same status when it ends its run.
 */

import { defaultGithubRules, type GithubRuleOverrides } from '@mastra/factory/integrations/github/default-rules';

import type { RejectedIssue } from './issue.ts';
import type { HotfixStatus } from './status.ts';

type Rule = NonNullable<GithubRuleOverrides['pullRequestMerged']>;
type RuleContext = Parameters<Rule>[0];
type RuleDecision = Awaited<ReturnType<Rule>>;

export interface HotfixRulesOptions {
  /** The key of the hotfix board. */
  boardKey: string;
  /** The repository of the release lines, as `owner/repo`. */
  repository: string;
  /** The phase keys that the rules move cards to and from. */
  phases: { forwardMerge: string; merging: string; needsPerson: string; done: string; canceled: string };
  /** Reads the hotfix of an issue on GitHub. */
  status: (issue: number) => Promise<HotfixStatus | RejectedIssue>;
  /** False while the configuration is not checked or is incorrect. Then every card keeps the other rules. Default: true. */
  enabled?: () => boolean;
}

const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/;

/** The number of the issue of a card, when the card is an issue of `repository`. */
export function issueOfCard(item: { url: string | null } | undefined, repository: string): number | null {
  const match = ISSUE_URL.exec(item?.url ?? '');
  if (!match || match[1]!.toLowerCase() !== repository.toLowerCase()) return null;
  return Number(match[2]);
}

/** Where a hotfix card goes after a pull request of the issue merged or closed. Null when it stays. */
export function hotfixMove(
  status: HotfixStatus,
  pullRequest: number,
  phase: string | undefined,
  phases: HotfixRulesOptions['phases'],
): { stage: string; text: string } | null {
  if (!phase || phase === phases.done || phase === phases.canceled || phase === phases.forwardMerge) return null;
  const original = status.original.pullRequest;
  const closed = [status.original, ...status.forward].filter(target => target.pullRequest?.state === 'closed');
  if (closed.length > 0) {
    if (phase === phases.needsPerson) return null;
    return {
      stage: phases.needsPerson,
      text: `Pull request ${closed.map(target => `#${target.pullRequest!.number} into ${target.base}`).join(', ')} was closed without a merge, so the fix does not reach every target. A person decides what happens next.`,
    };
  }
  if (original?.number === pullRequest && original.state === 'merged') {
    // A card that waits for merges already had its forward merge: GitHub sent the event again.
    if (phase === phases.merging) return null;
    return { stage: phases.forwardMerge, text: `The original pull request #${pullRequest} into ${status.original.base} merged. The factory now opens the forward-merge pull requests.` };
  }
  if (status.stage === 'all-merged') {
    return { stage: phases.done, text: `Every pull request of the hotfix is merged, the one into ${status.forward[status.forward.length - 1]?.base ?? 'the final target'} too.` };
  }
  if (status.stage === 'confirm-skip' && phase !== phases.needsPerson) {
    const skipped = status.forward.filter(target => target.skipped).map(target => `${target.target} (${target.skipped})`);
    return {
      stage: phases.needsPerson,
      text: `Every pull request is merged, but the factory opened no pull request into ${skipped.join(', ')}. Confirm that the fix is not needed there, and then move the card to Done.`,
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
    const issue = issueOfCard(context.item, options.repository);
    const pullRequest = context.pullRequest;
    // A pull request that is not a hotfix branch of the issue moves nothing on the hotfix board.
    if (!issue || !pullRequest || !pullRequest.headBranch.startsWith(`hotfix/${issue}-`)) return undefined;
    let status: HotfixStatus | RejectedIssue;
    try {
      status = await options.status(issue);
    } catch (error) {
      console.warn(`[hotfix] Could not read the pull requests of ${options.repository}#${issue}, so the card stays where it is: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
    if (!('stage' in status)) return undefined;
    const move = hotfixMove(status, pullRequest.number, context.item?.stages[0], options.phases);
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
