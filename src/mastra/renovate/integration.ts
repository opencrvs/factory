import type { ApiRoute } from '@mastra/core/server';
import type { FactoryIntegration, IntegrationTools } from '@mastra/factory';

import { repositoryName } from '../hotfix/config.ts';
import { createRenovateTools, type RenovateToolsOptions } from './tools.ts';

/**
 * Gives the agent tools of the Renovate board (see tools.ts) to the sessions
 * of Factory. The tools refuse a call from a session that does not work a card
 * in Prescreen.
 */
export class RenovateIntegration implements FactoryIntegration {
  readonly id = 'renovate';
  readonly #options: RenovateToolsOptions;
  readonly #tools: ReturnType<typeof createRenovateTools>;

  constructor(options: RenovateToolsOptions) {
    this.#options = options;
    this.#tools = createRenovateTools(options);
  }

  routes(): ApiRoute[] {
    return [];
  }

  async agentTools(): Promise<IntegrationTools> {
    return this.#tools as unknown as IntegrationTools;
  }

  diagnostics(): Record<string, unknown> {
    const { config, boardKey } = this.#options;
    return { configured: true, boardKey, repository: repositoryName(config.repository) };
  }
}
