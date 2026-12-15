import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import type { FactoryIntegration, IntegrationTools } from '@mastra/factory';
import { findSessionRunBinding } from '@mastra/factory/rules/binding-context';
import type { WorkItemsStorage } from '@mastra/factory/storage/domains/work-items/base';

import { repositoryName } from './config.ts';
import { createHotfixTools, type BoundCard, type HotfixToolsOptions } from './tools.ts';

/**
 * Gives the agent tools of the hotfix board (see tools.ts) to the sessions of
 * Factory. The tools that change something refuse a call from a session that
 * does not work the right card in the right phase.
 */
export class HotfixIntegration implements FactoryIntegration {
  readonly id = 'hotfix';
  readonly #options: HotfixToolsOptions;
  readonly #tools: ReturnType<typeof createHotfixTools>;

  constructor(options: HotfixToolsOptions) {
    this.#options = options;
    this.#tools = createHotfixTools(options);
  }

  routes(): ApiRoute[] {
    return [];
  }

  async agentTools(): Promise<IntegrationTools> {
    return this.#tools as unknown as IntegrationTools;
  }

  diagnostics(): Record<string, unknown> {
    const { config, boardKey, security } = this.#options;
    return {
      configured: true,
      boardKey,
      repository: repositoryName(config.repository),
      supportedLines: config.supportedLines,
      finalTarget: config.finalTarget,
      documentationRepository: repositoryName(config.documentationRepository),
      security: security
        ? {
            issues: repositoryName(security.config.issues),
            embargo: repositoryName(security.config.embargo),
            patchRepositories: security.config.patchRepositories.map(repositoryName),
          }
        : null,
    };
  }
}

/**
 * Finds the card of the session that calls a tool, from its run binding.
 * The binding and the Card type are not a public API of `@mastra/factory`, so
 * an upgrade can change them. Then the tools refuse every call that needs a
 * card, and change nothing.
 */
export function factoryCardOf(workItems: () => WorkItemsStorage): (requestContext: RequestContext | undefined) => Promise<BoundCard | null> {
  return async requestContext => {
    try {
      const storage = workItems();
      const binding = await findSessionRunBinding(requestContext, storage);
      if (!binding) return null;
      const card = await storage.get({ orgId: binding.orgId, id: binding.workItemId });
      if (!card) return null;
      const source = card.externalSource;
      return {
        board: card.board,
        stage: card.stages[0],
        title: card.title,
        issueUrl: source && source.type === 'issue' ? (source.url ?? null) : null,
      };
    } catch (error) {
      console.warn(`[hotfix] Could not read the card of the session: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
}
