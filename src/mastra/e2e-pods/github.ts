import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';

import type { E2EPodsConfig } from './job.ts';

export interface CiRun {
  id: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  url: string;
}

/** What the E2E pod tools read on GitHub. githubAppE2EPods() reads it as the Factory GitHub App. */
export interface E2EPodsGithub {
  /** The full SHA of a branch, tag or commit of the test repository. Null when it does not exist. */
  resolveCommit(ref: string): Promise<string | null>;
  /** The E2E runs of CI that started at `since` or later. */
  ciRuns(since: Date): Promise<CiRun[]>;
}

export function githubAppE2EPods(app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>, config: E2EPodsConfig): E2EPodsGithub {
  async function client(owner: string) {
    const { data } = await app.getAppOctokit().rest.apps.getOrgInstallation({ org: owner });
    return app.getInstallationOctokit(data.id);
  }
  return {
    async resolveCommit(ref) {
      const octokit = await client(config.repository.owner);
      try {
        const { data } = await octokit.rest.repos.getCommit({ ...config.repository, ref });
        return data.sha;
      } catch (error) {
        // 404: no such ref. 422: GitHub cannot read the ref as a commit.
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 422) return null;
        throw error;
      }
    },
    async ciRuns(since) {
      const { owner, repo, workflow } = config.ciWorkflow;
      const octokit = await client(owner);
      const { data } = await octokit.rest.actions.listWorkflowRuns({ owner, repo, workflow_id: workflow, created: `>=${since.toISOString()}`, per_page: 50 });
      return data.workflow_runs.map(run => ({
        id: run.id,
        status: run.status ?? 'unknown',
        createdAt: new Date(run.created_at),
        updatedAt: new Date(run.updated_at),
        url: run.html_url,
      }));
    },
  };
}
