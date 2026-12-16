import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';

import type { RepositoryRef } from '../findings/github.ts';

/** A GitHub Actions workflow that runs the E2E suite and uploads the retries-shard-* artifacts. */
export interface E2ESource {
  /** A short name for the log and the evidence. */
  name: string;
  owner: string;
  repo: string;
  /** The file name of the workflow, such as `deploy-to-feature-environment.yml`. */
  workflow: string;
  /** True when the run tested develop or a release branch, not a pull request. */
  mainline(run: GithubRun): boolean;
  /** The branch of opencrvs-core that the run tested, when the run does not give it. */
  branch?(run: GithubRun): string | null;
  /** The commit or image tag of opencrvs-core that the run tested, when the run does not give it. */
  coreRef?(run: GithubRun): string | null;
}

/** A completed workflow run, as GitHub lists it. */
export interface GithubRun {
  id: number;
  /** The attempt of the latest run. Earlier attempts have their own artifacts. */
  attempt: number;
  event: string;
  branch: string | null;
  headSha: string | null;
  /** The pull requests of the run. GitHub gives none for a pull request from a fork. */
  pullRequests: number[];
  conclusion: string | null;
  createdAt: Date;
  url: string;
  title: string;
}

export interface RunArtifact {
  id: number;
  name: string;
  expired: boolean;
}

/** A pull request that closes the issue when it merges. */
export interface FixPullRequest {
  number: number;
  url: string;
  mergedAt: Date;
}

export interface IssueStatus {
  number: number;
  url: string;
  state: 'open' | 'closed';
  closedAt: Date | null;
  /** The merged pull requests that link the issue, oldest first. */
  fixes: FixPullRequest[];
}

/** What the flaky-e2e input reads and does on GitHub. githubAppFlakyE2E() does it as the Factory GitHub App. */
export interface FlakyE2EGithub {
  /** The completed runs of the workflow that started at `since` or later. */
  listRuns(source: E2ESource, since: Date): Promise<GithubRun[]>;
  listArtifacts(source: E2ESource, runId: number): Promise<RunArtifact[]>;
  downloadArtifact(source: E2ESource, artifactId: number): Promise<Uint8Array>;
  /** An issue of the findings repository. Null when it does not exist. */
  issue(number: number): Promise<IssueStatus | null>;
  comment(issueNumber: number, body: string): Promise<{ url: string }>;
  setIssueState(issueNumber: number, state: 'open' | 'closed'): Promise<void>;
}

/** The E2E runs that the flaky-e2e input reads. */
export const E2E_SOURCES: readonly E2ESource[] = [
  {
    // Runs on each pull request in opencrvs-core.
    name: 'opencrvs-core pull requests',
    owner: 'opencrvs',
    repo: 'opencrvs-core',
    workflow: 'deploy-to-feature-environment.yml',
    mainline: run => run.event === 'push' && (run.branch === 'develop' || (run.branch?.startsWith('release/') ?? false)),
  },
  {
    // build-images-from-branch.yml in opencrvs-core starts it with the event
    // run_e2e for each new image of develop. The run name has the image tag:
    // "E2E by <person> (core: <tag>)". A person can also start it by hand
    // for another branch, which the run does not show.
    name: 'develop',
    owner: 'opencrvs',
    repo: 'opencrvs-testland-infrastructure',
    workflow: 'deploy-and-e2e.yml',
    mainline: run => run.event === 'repository_dispatch',
    branch: run => (run.event === 'repository_dispatch' ? 'develop' : null),
    coreRef: run => /\(core: ([^)\s]+)\)/.exec(run.title)?.[1] ?? null,
  },
];

const ISSUE_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        number
        url
        state
        closedAt
        closedByPullRequestsReferences(first: 20, includeClosedPrs: true) {
          nodes { number url merged mergedAt }
        }
      }
    }
  }`;

interface IssueData {
  repository: {
    issue: {
      number: number;
      url: string;
      state: string;
      closedAt: string | null;
      closedByPullRequestsReferences: { nodes: Array<{ number: number; url: string; merged: boolean; mergedAt: string | null }> };
    } | null;
  } | null;
}

/** An installation client is good for one hour. The input gets a new one after 30 minutes. */
const CLIENT_TTL_MS = 30 * 60_000;

/**
 * Does the GitHub part of the flaky-e2e input as the Factory GitHub App. The
 * app needs "Actions: read" on the repositories of the E2E runs, and
 * "Issues: write" on the findings repository.
 */
export function githubAppFlakyE2E(app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>, findings: RepositoryRef): FlakyE2EGithub {
  const clients = new Map<string, { octokit: ReturnType<GithubIntegration['getInstallationOctokit']>; at: number }>();
  async function client(owner: string) {
    const cached = clients.get(owner);
    if (cached && Date.now() - cached.at < CLIENT_TTL_MS) return cached.octokit;
    const { data } = await app.getAppOctokit().rest.apps.getOrgInstallation({ org: owner });
    const octokit = app.getInstallationOctokit(data.id);
    clients.set(owner, { octokit, at: Date.now() });
    return octokit;
  }

  return {
    async listRuns(source, since) {
      const octokit = await client(source.owner);
      const runs = await octokit.paginate(octokit.rest.actions.listWorkflowRuns, {
        owner: source.owner,
        repo: source.repo,
        workflow_id: source.workflow,
        status: 'completed',
        created: `>=${since.toISOString()}`,
        per_page: 100,
      });
      return runs.map(run => ({
        id: run.id,
        attempt: run.run_attempt ?? 1,
        event: run.event,
        branch: run.head_branch ?? null,
        headSha: run.head_sha ?? null,
        pullRequests: (run.pull_requests ?? []).map(pull => pull.number),
        conclusion: run.conclusion ?? null,
        createdAt: new Date(run.created_at),
        url: run.html_url,
        title: run.display_title,
      }));
    },
    async listArtifacts(source, runId) {
      const octokit = await client(source.owner);
      const artifacts = await octokit.paginate(octokit.rest.actions.listWorkflowRunArtifacts, {
        owner: source.owner,
        repo: source.repo,
        run_id: runId,
        per_page: 100,
      });
      return artifacts.map(artifact => ({ id: artifact.id, name: artifact.name, expired: artifact.expired }));
    },
    async downloadArtifact(source, artifactId) {
      const octokit = await client(source.owner);
      const { data } = await octokit.rest.actions.downloadArtifact({ owner: source.owner, repo: source.repo, artifact_id: artifactId, archive_format: 'zip' });
      return new Uint8Array(data as ArrayBuffer);
    },
    async issue(number) {
      const octokit = await client(findings.owner);
      const data = await octokit.graphql<IssueData>(ISSUE_QUERY, { owner: findings.owner, repo: findings.repo, number });
      const issue = data.repository?.issue;
      if (!issue) return null;
      return {
        number: issue.number,
        url: issue.url,
        state: issue.state === 'OPEN' ? 'open' : 'closed',
        closedAt: issue.closedAt ? new Date(issue.closedAt) : null,
        fixes: issue.closedByPullRequestsReferences.nodes
          .filter(pull => pull.merged && pull.mergedAt)
          .map(pull => ({ number: pull.number, url: pull.url, mergedAt: new Date(pull.mergedAt!) }))
          .sort((a, b) => a.mergedAt.getTime() - b.mergedAt.getTime()),
      };
    },
    async comment(issueNumber, body) {
      const octokit = await client(findings.owner);
      const { data } = await octokit.rest.issues.createComment({ ...findings, issue_number: issueNumber, body });
      return { url: data.html_url };
    },
    async setIssueState(issueNumber, state) {
      const octokit = await client(findings.owner);
      await octokit.rest.issues.update({ ...findings, issue_number: issueNumber, state, ...(state === 'closed' ? { state_reason: 'completed' as const } : {}) });
    },
  };
}
