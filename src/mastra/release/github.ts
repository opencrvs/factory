import { clientFor, notFound, readFile, type App } from '../hotfix/github.ts';
import type { RepositoryRef } from '../hotfix/config.ts';

/** An issue of a milestone, with the Status of each project it is on and its pull requests. */
export interface MilestoneIssue {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  /** Why GitHub closed it: `completed`, `not_planned` or `duplicate`. Null for an open issue. */
  stateReason: string | null;
  /** One entry for each project that the issue is on. `status` is null when the Status field is empty. */
  projects: Array<{ owner: string; number: number; status: string | null }>;
  /** The pull requests that close or link the issue. */
  pullRequests: Array<{ number: number; url: string; state: 'open' | 'closed' | 'merged'; base: string }>;
}

export interface Milestone {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
}

export interface WorkflowRun {
  id: number;
  url: string;
  title: string;
  /** GitHub's status: `queued`, `in_progress`, `waiting` (for an environment approval), `completed` and others. */
  status: string;
  /** For a completed run: `success`, `failure`, `cancelled` and others. */
  conclusion: string | null;
  createdAt: string;
}

/** A pull request from one branch into another. */
export interface BranchPullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  /** The commit that the merge made on the base branch. Null when it is not merged. */
  mergeCommit: string | null;
}

/** What `head` has that `base` does not have. */
export interface Comparison {
  /** `ahead`: `head` has all the commits of `base`, and more. */
  status: 'ahead' | 'behind' | 'identical' | 'diverged';
  /** The number of commits of `head` that `base` does not have. */
  aheadBy: number;
  /** Those commits, at most 250. */
  commits: Array<{ sha: string; message: string }>;
  /** The files that changed, at most 300. */
  files: string[];
}

/** The prefix of the only branches that the factory writes in the repository of the releases. */
export const RELEASE_PULL_REQUEST_PREFIX = 'release-pr/';

export type DispatchResult = { ok: true } | { ok: false; status: number; message: string };

/** What the release board reads and changes in the repository of the releases. */
export interface ReleaseBoardGithub {
  /** The commit at the head of a branch, or null when the branch does not exist. */
  branchHead(branch: string): Promise<string | null>;
  /** The text of a file at a ref, or null when the file does not exist. */
  fileAt(path: string, ref: string): Promise<string | null>;
  /** The names of the folders in a folder at a ref, sorted. Empty when the folder does not exist. */
  foldersIn(path: string, ref: string): Promise<string[]>;
  /** The Factory GitHub App can read the repository. */
  readable(): Promise<boolean>;
  /** The versions X.Y.Z of the tags vX.Y.Z. Tags such as v2.2.0-beta are not in the list. */
  releasedVersions(): Promise<string[]>;
  tagExists(tag: string): Promise<boolean>;
  /** The draft release of a tag, or null when there is none. */
  draftRelease(tag: string): Promise<{ id: number; name: string } | null>;
  /** The published release of a tag, or null when there is none. */
  publishedRelease(tag: string): Promise<{ url: string; body: string } | null>;
  openPullRequestsInto(base: string): Promise<Array<{ number: number; url: string; title: string; head: string }>>;
  /** Makes a lightweight tag on a commit, like the earlier releases. */
  createTag(tag: string, sha: string): Promise<void>;
  /** Publishes the draft release on the tag. It is not a pre-release. */
  publishRelease(id: number, release: { tag: string; name: string; body: string; latest: boolean }): Promise<{ url: string }>;
  /** The milestone with the title `X.Y.Z` or `vX.Y.Z`, open or closed. */
  milestone(version: string): Promise<Milestone | null>;
  milestoneIssues(milestone: number): Promise<MilestoneIssue[]>;
  milestoneOpenPullRequests(milestone: number): Promise<Array<{ number: number; url: string }>>;
  /** The bodies of the comments of the Factory GitHub App on an issue. */
  factoryComments(issue: number): Promise<string[]>;
  comment(issue: number, body: string): Promise<void>;
  /** Closes an issue as completed. */
  closeIssue(issue: number): Promise<void>;
  closeMilestone(milestone: number): Promise<void>;
  /** The runs of a workflow that a person or the factory started on a branch, newest first. */
  workflowRuns(workflow: string, branch: string): Promise<WorkflowRun[]>;
  /** The jobs of a run that did not succeed. */
  failedJobs(runId: number): Promise<Array<{ name: string; url: string }>>;
  /** Starts a workflow_dispatch workflow. GitHub refuses it when the GitHub App cannot write Actions. */
  dispatchWorkflow(workflow: string, ref: string, inputs: Record<string, string>): Promise<DispatchResult>;
  /** The newest commits of a branch that changed a file. */
  commitsTouching(path: string, branch: string): Promise<Array<{ sha: string; message: string }>>;
  /** What `head` has that `base` does not have. Each one is a branch, a tag or a commit. */
  compare(base: string, head: string): Promise<Comparison>;
  /** The pull requests from the branch `head` into the branch `base`, open, closed or merged, newest first. */
  pullRequestsFrom(head: string, base: string): Promise<BranchPullRequest[]>;
  updatePullRequestBody(number: number, body: string): Promise<void>;
  /**
   * Makes one commit on `parent` that changes `files` (an empty commit when
   * there are none), and points `branch` to it, also when the branch exists.
   * It writes only the branches `release-pr/...`. Returns the commit.
   */
  commitToBranch(branch: string, parent: string, message: string, files: Record<string, string>): Promise<string>;
}

/**
 * What the release board reads and changes in opencrvs/infrastructure: each
 * release of opencrvs-core has the tag vX.Y.Z and a release there too.
 */
export type InfrastructureGithub = Pick<
  ReleaseBoardGithub,
  'readable' | 'branchHead' | 'fileAt' | 'releasedVersions' | 'tagExists' | 'draftRelease' | 'publishedRelease' | 'createTag' | 'publishRelease'
>;

/** What the release board reads on npm. */
export interface NpmRegistry {
  /** The versions and the dist-tags of a package, or null when the package does not exist. */
  packageInfo(name: string): Promise<{ versions: string[]; distTags: Record<string, string> } | null>;
}

const MILESTONE_ISSUES_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      milestone(number: $number) {
        issues(first: 50, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            number title url state stateReason
            projectItems(first: 20) {
              nodes {
                project { number owner { ... on Organization { login } ... on User { login } } }
                status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
              }
            }
            closedByPullRequestsReferences(first: 20, includeClosedPrs: true) {
              nodes { number url state baseRefName }
            }
          }
        }
      }
    }
  }`;

interface MilestoneIssuesData {
  repository: {
    milestone: {
      issues: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{
          number: number;
          title: string;
          url: string;
          state: 'OPEN' | 'CLOSED';
          stateReason: string | null;
          projectItems: { nodes: Array<{ project: { number: number; owner: { login?: string } | null } | null; status: { name?: string } | null }> };
          closedByPullRequestsReferences: { nodes: Array<{ number: number; url: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; baseRefName: string }> };
        }>;
      };
    } | null;
  } | null;
}

/**
 * Does the GitHub part of the release board as the Factory GitHub App. The app
 * needs write access to the contents and the issues of the repository, read
 * access to its Actions and to the organization projects, and write access to
 * Actions to start the toolkit publish. It never merges a pull request.
 */
export function githubAppRelease(app: App, repository: RepositoryRef, appLogin: string): ReleaseBoardGithub {
  const client = clientFor(app, repository.owner);
  const repo = { owner: repository.owner, repo: repository.repo };
  return {
    async branchHead(branch) {
      try {
        const { data } = await (await client()).rest.git.getRef({ ...repo, ref: `heads/${branch}` });
        return data.object.sha;
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async fileAt(path, ref) {
      return (await readFile(await client(), repo, path, ref))?.text ?? null;
    },
    async foldersIn(path, ref) {
      try {
        const { data } = await (await client()).rest.repos.getContent({ ...repo, path, ref });
        return Array.isArray(data) ? data.filter(entry => entry.type === 'dir').map(entry => entry.name).sort() : [];
      } catch (error) {
        if (notFound(error)) return [];
        throw error;
      }
    },
    async readable() {
      try {
        await (await client()).rest.repos.get(repo);
        return true;
      } catch (error) {
        if (notFound(error)) return false;
        throw error;
      }
    },
    async releasedVersions() {
      const octokit = await client();
      const refs = await octokit.paginate(octokit.rest.git.listMatchingRefs, { ...repo, ref: 'tags/v', per_page: 100 });
      return refs.map(ref => /^refs\/tags\/v(\d+\.\d+\.\d+)$/.exec(ref.ref)?.[1]).filter((version): version is string => Boolean(version));
    },
    async tagExists(tag) {
      try {
        await (await client()).rest.git.getRef({ ...repo, ref: `tags/${tag}` });
        return true;
      } catch (error) {
        if (notFound(error)) return false;
        throw error;
      }
    },
    async draftRelease(tag) {
      const octokit = await client();
      const releases = await octokit.paginate(octokit.rest.repos.listReleases, { ...repo, per_page: 100 });
      const draft = releases.find(release => release.draft && release.tag_name === tag);
      return draft ? { id: draft.id, name: draft.name ?? '' } : null;
    },
    async publishedRelease(tag) {
      try {
        const { data } = await (await client()).rest.repos.getReleaseByTag({ ...repo, tag });
        return data.draft ? null : { url: data.html_url, body: data.body ?? '' };
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async openPullRequestsInto(base) {
      const octokit = await client();
      const pulls = await octokit.paginate(octokit.rest.pulls.list, { ...repo, base, state: 'open', per_page: 100 });
      return pulls.map(pull => ({ number: pull.number, url: pull.html_url, title: pull.title, head: pull.head.ref }));
    },
    async createTag(tag, sha) {
      await (await client()).rest.git.createRef({ ...repo, ref: `refs/tags/${tag}`, sha });
    },
    async publishRelease(id, release) {
      const { data } = await (await client()).rest.repos.updateRelease({
        ...repo,
        release_id: id,
        tag_name: release.tag,
        name: release.name,
        body: release.body,
        draft: false,
        prerelease: false,
        make_latest: release.latest ? 'true' : 'false',
      });
      return { url: data.html_url };
    },
    async milestone(version) {
      const octokit = await client();
      const milestones = await octokit.paginate(octokit.rest.issues.listMilestones, { ...repo, state: 'all', per_page: 100 });
      const found = milestones.find(milestone => milestone.title.trim() === version || milestone.title.trim() === `v${version}`);
      return found ? { number: found.number, title: found.title, url: found.html_url, state: found.state === 'closed' ? 'closed' : 'open' } : null;
    },
    async milestoneIssues(milestone) {
      const octokit = await client();
      const issues: MilestoneIssue[] = [];
      let cursor: string | null = null;
      do {
        const data: MilestoneIssuesData = await octokit.graphql<MilestoneIssuesData>(MILESTONE_ISSUES_QUERY, { ...repo, number: milestone, cursor });
        const page = data.repository?.milestone?.issues;
        if (!page) break;
        for (const node of page.nodes) {
          issues.push({
            number: node.number,
            title: node.title,
            url: node.url,
            state: node.state === 'CLOSED' ? 'closed' : 'open',
            stateReason: node.stateReason ? node.stateReason.toLowerCase() : null,
            projects: node.projectItems.nodes.flatMap(item =>
              item.project ? [{ owner: item.project.owner?.login ?? '', number: item.project.number, status: item.status?.name ?? null }] : [],
            ),
            pullRequests: node.closedByPullRequestsReferences.nodes.map(pull => ({
              number: pull.number,
              url: pull.url,
              state: pull.state === 'MERGED' ? 'merged' : pull.state === 'OPEN' ? 'open' : 'closed',
              base: pull.baseRefName,
            })),
          });
        }
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (cursor);
      return issues;
    },
    async milestoneOpenPullRequests(milestone) {
      const octokit = await client();
      const items = await octokit.paginate(octokit.rest.issues.listForRepo, { ...repo, milestone: String(milestone), state: 'open', per_page: 100 });
      return items.filter(item => item.pull_request).map(item => ({ number: item.number, url: item.html_url }));
    },
    async factoryComments(issue) {
      const octokit = await client();
      const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...repo, issue_number: issue, per_page: 100 });
      return comments.filter(comment => comment.user?.login === appLogin).map(comment => comment.body ?? '');
    },
    async comment(issue, body) {
      await (await client()).rest.issues.createComment({ ...repo, issue_number: issue, body });
    },
    async closeIssue(issue) {
      await (await client()).rest.issues.update({ ...repo, issue_number: issue, state: 'closed', state_reason: 'completed' });
    },
    async closeMilestone(milestone) {
      await (await client()).rest.issues.updateMilestone({ ...repo, milestone_number: milestone, state: 'closed' });
    },
    async workflowRuns(workflow, branch) {
      const { data } = await (await client()).rest.actions.listWorkflowRuns({ ...repo, workflow_id: workflow, branch, event: 'workflow_dispatch', per_page: 50 });
      return data.workflow_runs.map(run => ({
        id: run.id,
        url: run.html_url,
        title: run.display_title,
        status: run.status ?? 'unknown',
        conclusion: run.conclusion ?? null,
        createdAt: run.created_at,
      }));
    },
    async failedJobs(runId) {
      const octokit = await client();
      const jobs = await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, { ...repo, run_id: runId, per_page: 100 });
      return jobs.filter(job => job.conclusion && job.conclusion !== 'success' && job.conclusion !== 'skipped').map(job => ({ name: job.name, url: job.html_url ?? '' }));
    },
    async dispatchWorkflow(workflow, ref, inputs) {
      try {
        await (await client()).rest.actions.createWorkflowDispatch({ ...repo, workflow_id: workflow, ref, inputs });
        return { ok: true };
      } catch (error) {
        const status = (error as { status?: number }).status ?? 0;
        if (status === 403 || status === 404 || status === 422) {
          return { ok: false, status, message: error instanceof Error ? error.message : String(error) };
        }
        throw error;
      }
    },
    async commitsTouching(path, branch) {
      const { data } = await (await client()).rest.repos.listCommits({ ...repo, sha: branch, path, per_page: 20 });
      return data.map(commit => ({ sha: commit.sha, message: commit.commit.message }));
    },
    async compare(base, head) {
      const { data } = await (await client()).rest.repos.compareCommitsWithBasehead({ ...repo, basehead: `${base}...${head}`, per_page: 100 });
      return {
        status: data.status,
        aheadBy: data.ahead_by,
        commits: data.commits.map(commit => ({ sha: commit.sha, message: commit.commit.message })),
        files: (data.files ?? []).map(file => file.filename),
      };
    },
    async pullRequestsFrom(head, base) {
      const octokit = await client();
      const pulls = await octokit.paginate(octokit.rest.pulls.list, { ...repo, head: `${repository.owner}:${head}`, base, state: 'all', per_page: 100 });
      return pulls
        .map(pull => ({
          number: pull.number,
          url: pull.html_url,
          state: pull.merged_at ? ('merged' as const) : pull.state === 'open' ? ('open' as const) : ('closed' as const),
          mergeCommit: pull.merged_at ? (pull.merge_commit_sha ?? null) : null,
        }))
        .sort((a, b) => b.number - a.number);
    },
    async updatePullRequestBody(number, body) {
      await (await client()).rest.pulls.update({ ...repo, pull_number: number, body });
    },
    async commitToBranch(branch, parent, message, files) {
      if (!branch.startsWith(RELEASE_PULL_REQUEST_PREFIX)) throw new Error(`The release board writes only the branches ${RELEASE_PULL_REQUEST_PREFIX}..., not ${branch}.`);
      const octokit = await client();
      const { data: parentCommit } = await octokit.rest.git.getCommit({ ...repo, commit_sha: parent });
      const changes = Object.entries(files);
      const tree =
        changes.length === 0
          ? parentCommit.tree.sha
          : (
              await octokit.rest.git.createTree({
                ...repo,
                base_tree: parentCommit.tree.sha,
                tree: changes.map(([path, content]) => ({ path, mode: '100644' as const, type: 'blob' as const, content })),
              })
            ).data.sha;
      const { data: commit } = await octokit.rest.git.createCommit({ ...repo, message, tree, parents: [parent] });
      let exists = true;
      try {
        await octokit.rest.git.getRef({ ...repo, ref: `heads/${branch}` });
      } catch (error) {
        if (!notFound(error)) throw error;
        exists = false;
      }
      if (exists) await octokit.rest.git.updateRef({ ...repo, ref: `heads/${branch}`, sha: commit.sha, force: true });
      else await octokit.rest.git.createRef({ ...repo, ref: `refs/heads/${branch}`, sha: commit.sha });
      return commit.sha;
    },
  };
}

/** Reads the public npm registry. */
export function npmRegistry(fetchImpl: typeof fetch = fetch): NpmRegistry {
  return {
    async packageInfo(name) {
      const response = await fetchImpl(`https://registry.npmjs.org/${name.replace('/', '%2f')}`, { headers: { accept: 'application/vnd.npm.install-v1+json' } });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`The npm registry answered ${response.status} for ${name}.`);
      const data = (await response.json()) as { versions?: Record<string, unknown>; 'dist-tags'?: Record<string, string> };
      return { versions: Object.keys(data.versions ?? {}), distTags: data['dist-tags'] ?? {} };
    },
  };
}
