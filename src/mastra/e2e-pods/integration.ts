import type { ApiRoute } from '@mastra/core/server';
import type { FactoryIntegration, IntegrationTools } from '@mastra/factory';
import { getFactorySessionAddress } from '@mastra/factory/rules/binding-context';

import { createE2EPodsTools, type E2EPodsToolsOptions } from './tools.ts';

/**
 * Gives the agents tools to run an E2E test in a test pod and to read the pods
 * of the E2E environment (see tools.ts). The tools use the service account of
 * the factory pod. Its rights in Kubernetes are only these: start and read
 * jobs in the namespace of the test pods, and read pods and logs in the
 * namespaces of the E2E environment (opencrvs-testland-infrastructure,
 * environments/non-prod/factory/agent-pods.yaml). An agent runs as the same
 * user as the server, so it could use those rights without the tools too.
 */
export class E2EPodsIntegration implements FactoryIntegration {
  readonly id = 'e2e-pods';
  readonly #options: E2EPodsToolsOptions;
  readonly #tools: ReturnType<typeof createE2EPodsTools>;

  constructor(options: E2EPodsToolsOptions) {
    this.#options = { originOf: sessionOf, ...options };
    this.#tools = createE2EPodsTools(this.#options);
  }

  routes(): ApiRoute[] {
    return [];
  }

  async agentTools(): Promise<IntegrationTools> {
    return this.#tools as unknown as IntegrationTools;
  }

  diagnostics(): Record<string, unknown> {
    const { runsNamespace, readNamespaces, domain, image } = this.#options.config;
    return { configured: true, runsNamespace, readNamespaces, domain, image, tools: Object.keys(this.#tools) };
  }
}

/** The Factory session that calls a tool, for the annotation of the job. */
function sessionOf(requestContext: Parameters<typeof getFactorySessionAddress>[0]): string {
  const address = getFactorySessionAddress(requestContext) as { sessionId?: string } | null;
  return address?.sessionId ? `factory-session:${address.sessionId}` : 'factory';
}
