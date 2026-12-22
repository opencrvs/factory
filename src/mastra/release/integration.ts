import type { ApiRoute } from '@mastra/core/server';
import type { FactoryIntegration, IntegrationTools } from '@mastra/factory';

import { repositoryName } from '../hotfix/config.ts';
import { createReleaseTools, type ReleaseToolsOptions } from './tools.ts';

/**
 * Gives the agent tools of the release board (see tools.ts) to the sessions
 * of Factory. The tools that change something refuse a call from a session
 * that does not work a release card in Release.
 */
export class ReleaseIntegration implements FactoryIntegration {
  readonly id = 'release';
  readonly #options: ReleaseToolsOptions;
  readonly #tools: ReturnType<typeof createReleaseTools>;

  constructor(options: ReleaseToolsOptions) {
    this.#options = options;
    this.#tools = createReleaseTools(options);
  }

  routes(): ApiRoute[] {
    return [];
  }

  async agentTools(): Promise<IntegrationTools> {
    return this.#tools as unknown as IntegrationTools;
  }

  diagnostics(): Record<string, unknown> {
    const { config, boardKey } = this.#options;
    return {
      configured: true,
      boardKey,
      repository: repositoryName(config.repository),
      documentationRepository: repositoryName(config.documentationRepository),
      infrastructureRepository: repositoryName(config.infrastructure),
      projects: config.projects.map(project => `${project.name}: ${project.owner}/${project.number}`),
      toolkitWorkflow: config.toolkit.workflow,
    };
  }
}
