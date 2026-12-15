import type { ApiRoute } from '@mastra/core/server';
import type { FactoryIntegration } from '@mastra/factory';
import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { parseCreatedPullRequest } from '@mastra/factory/integrations/github/session-subscriptions';

const PULL_REQUEST_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/;

type PostToolObserverArgs = Parameters<NonNullable<FactoryIntegration['postToolObserver']>>[0];

export interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

/** What the integration does on GitHub. githubAppPullRequestLabels() does it as the Factory GitHub App. */
export interface LabelsGithub {
  addLabels(ref: PullRequestRef, labels: string[]): Promise<void>;
}

export interface PullRequestLabelsOptions {
  /** The labels that each pull request gets. */
  labels: string[];
  github: LabelsGithub;
}

/**
 * Adds labels to each pull request that an agent opens. An agent opens a pull
 * request with the source_control_create_change_request tool, or with
 * `gh pr create` in its sandbox. Factory finds both in the same way when it
 * subscribes the session to the pull request, and this integration uses the
 * same check.
 *
 * The labels go on right after the agent opens the pull request, so the CI
 * run of the `labeled` event sees them.
 */
export class PullRequestLabelsIntegration implements FactoryIntegration {
  readonly id = 'pull-request-labels';
  readonly #labels: string[];
  readonly #github: LabelsGithub;

  constructor(options: PullRequestLabelsOptions) {
    this.#labels = [...new Set(options.labels.map(label => label.trim()).filter(Boolean))];
    this.#github = options.github;
  }

  routes(): ApiRoute[] {
    return [];
  }

  async postToolObserver({ toolContext }: PostToolObserverArgs): Promise<void> {
    if (this.#labels.length === 0) return;
    const url = parseCreatedPullRequest(toolContext);
    const [, owner, repo, number] = (url && PULL_REQUEST_URL.exec(url)) || [];
    if (!owner || !repo || !number) return;
    const name = `${owner}/${repo}#${number}`;
    try {
      await this.#github.addLabels({ owner, repo, number: Number(number) }, this.#labels);
      console.info(`[pull-request-labels] Added ${this.#labels.map(label => `"${label}"`).join(', ')} to ${name}.`);
    } catch (error) {
      // The agent opened the pull request. A missing label must not stop its work.
      console.warn(`[pull-request-labels] Could not add the labels to ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  diagnostics(): Record<string, unknown> {
    return { configured: true, labels: this.#labels };
  }
}

/** Does the GitHub part of the integration as the Factory GitHub App. */
export function githubAppPullRequestLabels(app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>): LabelsGithub {
  return {
    async addLabels({ owner, repo, number }, labels) {
      // A new installation client each time: an installation token expires after one hour.
      const { data } = await app.getAppOctokit().rest.apps.getRepoInstallation({ owner, repo });
      await app.getInstallationOctokit(data.id).rest.issues.addLabels({ owner, repo, issue_number: number, labels });
    },
  };
}
