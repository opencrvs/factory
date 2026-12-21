/**
 * The GitHub rules of the release board, for the release pull request of a
 * card: the pull request from `release-pr/X.Y.Z` into `release/X.Y.x`, where X.Y.Z
 * is the version in the title of the card.
 *
 * - Opened: Factory files a pull request on the card that opened it only on a
 *   board with a pull request loop, and the release board has none. So
 *   Factory gave the release pull request a card of its own on the Main
 *   board. This rule attaches it to the release card instead.
 * - Merged while the card is in Waiting for review: the card goes to Waiting
 *   for go. People reviewed the changelog and the changes of the release.
 * - Closed without a merge while the card is in Waiting for review: the card
 *   goes to Needs a person.
 *
 * Every other pull request and card keeps the rules that it had (`base`, then
 * Factory's default rules).
 */

import { defaultGithubRules, type GithubRuleOverrides } from '@mastra/factory/integrations/github/default-rules';

import { branchOf, parseVersion, releasePullRequestBranch, versionOfReleaseTitle } from './config.ts';

type Rule = NonNullable<GithubRuleOverrides['pullRequestMerged']>;
type RuleContext = Parameters<Rule>[0];
type RuleDecision = Awaited<ReturnType<Rule>>;

export interface ReleaseRulesOptions {
  /** The key of the release board. */
  boardKey: string;
  /** The phase keys that the rules move cards from and to. */
  phases: { waitingForReview: string; waitingForGo: string; needsPerson: string };
}

/** The version of the card when the pull request of the event is its release pull request, or null. */
export function releasePullRequestOf(context: Pick<RuleContext, 'board' | 'item' | 'pullRequest'>, boardKey: string): string | null {
  if (context.board !== boardKey || !context.item || !context.pullRequest) return null;
  const version = versionOfReleaseTitle(context.item.title);
  const parsed = version ? parseVersion(version) : null;
  if (!version || !parsed) return null;
  const { headBranch, baseBranch } = context.pullRequest;
  return headBranch === releasePullRequestBranch(version) && baseBranch === branchOf(parsed) ? version : null;
}

export function releaseGithubRules(options: ReleaseRulesOptions, base: GithubRuleOverrides = {}): GithubRuleOverrides {
  type Event = 'pullRequestOpened' | 'pullRequestMerged' | 'pullRequestClosed';
  const fallback = (event: Event): Rule | null | undefined => (event in base ? base[event] : defaultGithubRules[event]);

  /**
   * Factory evaluates an opened pull request two times. The first evaluation
   * (`pullRequestIntake`) files the pull request: this rule adds `attachTo` to
   * that decision. Only for a pull request that the factory opened, which
   * Factory found the card of by its provenance.
   */
  const opened = async (context: RuleContext): Promise<RuleDecision> => {
    const other = fallback('pullRequestOpened');
    const decision = other ? await other(context) : undefined;
    if (context.pullRequestIntake !== true || !context.pullRequest?.factoryAuthored || !releasePullRequestOf(context, options.boardKey)) return decision;
    if (!decision || decision.type !== 'upsertLinkedWorkItem' || decision.attachTo || decision.closesIssue) return decision;
    return { ...decision, attachTo: { workItemId: context.item!.id } };
  };

  const decide = async (event: 'pullRequestMerged' | 'pullRequestClosed', context: RuleContext): Promise<RuleDecision> => {
    const version = releasePullRequestOf(context, options.boardKey);
    if (!version) {
      const other = fallback(event);
      return other ? other(context) : undefined;
    }
    const pull = context.pullRequest!;
    if (context.item?.stages[0] !== options.phases.waitingForReview) return undefined;
    if (event === 'pullRequestMerged' && pull.merged) {
      return {
        type: 'transition',
        idempotencyKey: `${context.ingress.id}:release-pr-merged`,
        board: options.boardKey,
        stage: options.phases.waitingForGo,
        message: { text: `The release pull request #${pull.number} merged: people reviewed the changelog and the changes of ${version}. To give the go, move the card to Release.` },
      };
    }
    if (event === 'pullRequestClosed' && !pull.merged) {
      return {
        type: 'transition',
        idempotencyKey: `${context.ingress.id}:release-pr-closed`,
        board: options.boardKey,
        stage: options.phases.needsPerson,
        message: { text: `The release pull request #${pull.number} was closed without a merge. Move the card to Release pull request to open a new one, or cancel the release.` },
      };
    }
    return undefined;
  };

  return {
    ...base,
    pullRequestOpened: opened,
    pullRequestMerged: context => decide('pullRequestMerged', context),
    pullRequestClosed: context => decide('pullRequestClosed', context),
  };
}
