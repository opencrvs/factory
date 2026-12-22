/**
 * The GitHub rule for the Trivy cards on the Automations board. The issue is
 * in the private repository opencrvs/security, and its pull request is in
 * opencrvs-core. Factory attaches a pull request to the card that opened it
 * only when the pull request is in the repository of the issue. Without this
 * rule, the pull request gets a card of its own on the Main board, and the
 * Trivy card cannot enter Review.
 *
 * After that, Factory's default rules move the card, as for every other card
 * on the board.
 */

import { defaultGithubRules, type GithubRuleOverrides } from '@mastra/factory/integrations/github/default-rules';

import { isSecurityIssueUrl } from './issues.ts';

export function trivyGithubRules(options: { boardKey: string; codeRepository: string }, base: GithubRuleOverrides = {}): GithubRuleOverrides {
  const other = 'pullRequestOpened' in base ? base.pullRequestOpened : defaultGithubRules.pullRequestOpened;
  return {
    ...base,
    /** Factory evaluates an opened pull request two times. The evaluation with `pullRequestIntake` files the pull request. */
    pullRequestOpened: async context => {
      const decision = other ? await other(context) : undefined;
      const { item, pullRequest } = context;
      if (context.pullRequestIntake !== true || context.board !== options.boardKey || !item || !isSecurityIssueUrl(item.url)) return decision;
      if (!pullRequest?.factoryAuthored || context.repository.fullName.toLowerCase() !== options.codeRepository.toLowerCase()) return decision;
      if (!decision || decision.type !== 'upsertLinkedWorkItem' || 'attachTo' in decision || 'closesIssue' in decision) return decision;
      return { ...decision, attachTo: { workItemId: item.id } };
    },
  };
}
