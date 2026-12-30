import type { RequestContext } from '@mastra/core/request-context';
import { findSessionRunBinding } from '@mastra/factory/rules/binding-context';
import type { WorkItemsStorage } from '@mastra/factory/storage/domains/work-items/base';

import { errorText } from './text.ts';

/** The card that the session of a tool call works on. */
export interface PullRequestCard {
  board: string | null;
  /** The phase of the card. */
  stage: string | undefined;
  /** Null for a card that is not a pull request. */
  pullRequestUrl: string | null;
}

/**
 * Finds the card of the session that calls a tool. It is the version of
 * factoryCardOf() in hotfix/integration.ts for cards that are pull requests.
 * When it cannot read the card, the tools refuse the call.
 */
export function pullRequestCardOf(workItems: () => Pick<WorkItemsStorage, 'findActiveRunBindingByThread' | 'get'>): (requestContext: RequestContext | undefined) => Promise<PullRequestCard | null> {
  return async requestContext => {
    try {
      const storage = workItems();
      const binding = await findSessionRunBinding(requestContext, storage);
      const card = binding && (await storage.get({ orgId: binding.orgId, id: binding.workItemId }));
      if (!card) return null;
      const source = card.externalSource;
      return { board: card.board, stage: card.stages[0], pullRequestUrl: source?.type === 'pull-request' ? (source.url ?? null) : null };
    } catch (error) {
      console.warn(`[renovate] Could not read the card of the session: ${errorText(error)}`);
      return null;
    }
  };
}
