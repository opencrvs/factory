import { clientFor, type App } from '../hotfix/github.ts';
import type { RepositoryRef } from '../hotfix/config.ts';

export interface RenovatePullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
  author: string;
  labels: string[];
  state: 'open' | 'closed';
  headSha: string;
  baseBranch: string;
}

export interface Check {
  name: string;
  /** The workflow of a GitHub Actions check. Null for other checks. */
  workflow: string | null;
  done: boolean;
  failed: boolean;
  url: string | null;
}

export interface MergeState {
  /** GitHub answers UNKNOWN while it computes the value. */
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  /** Null when the base branch needs no review. */
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
}

export interface Advisory {
  id: string;
  cve: string | null;
  url: string;
  summary: string;
  severity: string;
  description: string | null;
  vulnerabilities: Array<{ package: string | null; vulnerableVersionRange: string | null; firstPatchedVersion: string | null; vulnerableFunctions: readonly string[] }>;
}

/** What the Renovate board reads on GitHub. It has no method that changes something. */
export interface RenovateGithub {
  pullRequest(number: number): Promise<RenovatePullRequest>;
  branchHead(branch: string): Promise<string>;
  changedFiles(number: number): Promise<Array<{ filename: string; patch?: string }>>;
  /** The checks of one commit, so that the checks of a newer commit cannot mix in. */
  checks(sha: string): Promise<Check[]>;
  jobLog(jobId: number): Promise<string>;
  mergeState(number: number): Promise<MergeState>;
  /** 1 for the first attempt of a workflow run. Each rerun adds 1. */
  runAttempt(runId: number): Promise<number>;
  /** The text of a file at a commit, also when the file is larger than 1 MB. */
  fileAt(path: string, ref: string): Promise<string>;
  advisory(id: string): Promise<Advisory>;
  sourceRepository(owner: string, repo: string): Promise<{ archived: boolean; lastPushAt: string | null }>;
}

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

const CHECKS_QUERY = `
  query ($owner: String!, $repo: String!, $sha: GitObjectID!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      object(oid: $sha) {
        ... on Commit {
          statusCheckRollup {
            contexts(first: 100, after: $cursor) {
              pageInfo { hasNextPage endCursor }
              nodes {
                __typename
                ... on CheckRun { name status conclusion detailsUrl checkSuite { workflowRun { workflow { name } } } }
                ... on StatusContext { context state targetUrl }
              }
            }
          }
        }
      }
    }
  }`;

const MERGE_STATE_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) { pullRequest(number: $number) { mergeable reviewDecision } }
  }`;

export type CheckNode =
  | { __typename: 'CheckRun'; name: string; status: string; conclusion: string | null; detailsUrl: string | null; checkSuite: { workflowRun: { workflow: { name: string } } | null } | null }
  | { __typename: 'StatusContext'; context: string; state: string; targetUrl: string | null };

interface ChecksData {
  repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: CheckNode[] } } | null } | null } | null;
}

export function toCheck(node: CheckNode): Check {
  if (node.__typename === 'CheckRun') {
    return {
      name: node.name,
      workflow: node.checkSuite?.workflowRun?.workflow.name ?? null,
      done: node.status === 'COMPLETED',
      failed: FAILED_CONCLUSIONS.has(node.conclusion ?? ''),
      url: node.detailsUrl,
    };
  }
  return { name: node.context, workflow: null, done: node.state !== 'PENDING' && node.state !== 'EXPECTED', failed: node.state === 'FAILURE' || node.state === 'ERROR', url: node.targetUrl };
}

/** Reads GitHub as the Factory GitHub App. The app needs read access to contents, pull requests, checks, commit statuses and Actions. */
export function githubAppRenovate(app: App, repository: RepositoryRef): RenovateGithub {
  const client = clientFor(app, repository.owner);
  const repo = { owner: repository.owner, repo: repository.repo };
  return {
    async pullRequest(number) {
      const { data } = await (await client()).rest.pulls.get({ ...repo, pull_number: number });
      return {
        number: data.number,
        url: data.html_url,
        title: data.title,
        body: data.body ?? '',
        author: data.user.login,
        labels: data.labels.map(label => label.name),
        state: data.state === 'open' ? 'open' : 'closed',
        headSha: data.head.sha,
        baseBranch: data.base.ref,
      };
    },
    async branchHead(branch) {
      const { data } = await (await client()).rest.git.getRef({ ...repo, ref: `heads/${branch}` });
      return data.object.sha;
    },
    async changedFiles(number) {
      const octokit = await client();
      const files = await octokit.paginate(octokit.rest.pulls.listFiles, { ...repo, pull_number: number, per_page: 100 });
      return files.map(({ filename, patch }) => ({ filename, ...(patch ? { patch } : {}) }));
    },
    async checks(sha) {
      const octokit = await client();
      const checks: Check[] = [];
      let cursor: string | null = null;
      do {
        const data: ChecksData = await octokit.graphql<ChecksData>(CHECKS_QUERY, { ...repo, sha, cursor });
        const contexts = data.repository?.object?.statusCheckRollup?.contexts;
        checks.push(...(contexts?.nodes ?? []).map(toCheck));
        cursor = contexts?.pageInfo.hasNextPage ? contexts.pageInfo.endCursor : null;
      } while (cursor);
      return checks;
    },
    async jobLog(jobId) {
      const { data } = await (await client()).rest.actions.downloadJobLogsForWorkflowRun({ ...repo, job_id: jobId });
      return String(data);
    },
    async mergeState(number) {
      const data = await (await client()).graphql<{ repository: { pullRequest: MergeState } }>(MERGE_STATE_QUERY, { ...repo, number });
      return data.repository.pullRequest;
    },
    async runAttempt(runId) {
      const { data } = await (await client()).rest.actions.getWorkflowRun({ ...repo, run_id: runId });
      return data.run_attempt ?? 1;
    },
    async fileAt(path, ref) {
      // The default format has no content for a file over 1 MB, and pnpm-lock.yaml is larger.
      const { data } = await (await client()).rest.repos.getContent({ ...repo, path, ref, mediaType: { format: 'raw' } });
      if (typeof data !== 'string') throw new Error(`${path} is not a text file at ${ref}.`);
      return data;
    },
    async advisory(id) {
      const { data } = await (await client()).rest.securityAdvisories.getGlobalAdvisory({ ghsa_id: id });
      return {
        id,
        cve: data.cve_id,
        url: data.html_url,
        summary: data.summary,
        severity: data.severity,
        description: data.description,
        vulnerabilities: (data.vulnerabilities ?? []).map(entry => ({
          package: entry.package?.name ?? null,
          vulnerableVersionRange: entry.vulnerable_version_range,
          firstPatchedVersion: entry.first_patched_version,
          vulnerableFunctions: entry.vulnerable_functions ?? [],
        })),
      };
    },
    async sourceRepository(owner, name) {
      const { data } = await (await client()).rest.repos.get({ owner, repo: name });
      return { archived: data.archived, lastPushAt: data.pushed_at };
    },
  };
}
