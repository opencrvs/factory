import type { RepositoryRef } from '../hotfix/config.ts';
import { clientFor, type App } from '../hotfix/github.ts';

/**
 * What the worker of the Renovate board changes on GitHub. Only the worker
 * gets it, never a tool of an agent. It has no merge: a person merges.
 */
export interface RenovateGithubWrites {
  addLabel(number: number, label: string): Promise<void>;
  /** Does nothing when the pull request does not have the label. */
  removeLabel(number: number, label: string): Promise<void>;
  rerunFailedJobs(runId: number): Promise<void>;
  close(number: number): Promise<void>;
  comment(number: number, body: string): Promise<void>;
}

/** Writes as the Factory GitHub App. The app needs write access to issues, pull requests and Actions. */
export function githubAppRenovateWrites(app: App, repository: RepositoryRef): RenovateGithubWrites {
  const client = clientFor(app, repository.owner);
  const repo = { owner: repository.owner, repo: repository.repo };
  return {
    async addLabel(number, label) {
      await (await client()).rest.issues.addLabels({ ...repo, issue_number: number, labels: [label] });
    },
    async removeLabel(number, label) {
      try {
        await (await client()).rest.issues.removeLabel({ ...repo, issue_number: number, name: label });
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
      }
    },
    async rerunFailedJobs(runId) {
      await (await client()).rest.actions.reRunWorkflowFailedJobs({ ...repo, run_id: runId });
    },
    async close(number) {
      await (await client()).rest.pulls.update({ ...repo, pull_number: number, state: 'closed' });
    },
    async comment(number, body) {
      await (await client()).rest.issues.createComment({ ...repo, issue_number: number, body });
    },
  };
}
