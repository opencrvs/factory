import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';

import type { RepositoryRef } from './config.ts';
import type { DocsGithub, ReleaseGithub } from './release.ts';
import type { HotfixPullRequest, StatusGithub } from './status.ts';

export type App = Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>;
export type Octokit = Awaited<ReturnType<App['getInstallationOctokit']>>;

/**
 * The result of a linked branch. GitHub links a pull request to an issue
 * from closing keywords only when the pull request goes into the default
 * branch. A pull request from a branch that was made as a linked branch of
 * the issue is linked into any branch. GitHub cannot link a branch that
 * already exists.
 */
export type LinkedBranchResult =
  | { status: 'created'; sha: string }
  | { status: 'exists'; linked: boolean }
  | { status: 'failed'; message: string };

/** An issue that a linked branch links to. It can be in another repository of the same owner. */
export interface LinkedIssue {
  repository: RepositoryRef;
  number: number;
}

/**
 * How the commit `head` relates to the commit `base` in a repository:
 * `identical` or `ahead` means that `head` contains `base`. `missing` means
 * that the repository does not have one of the commits.
 */
export type CompareStatus = 'identical' | 'ahead' | 'behind' | 'diverged' | 'missing';

/**
 * Everything that the hotfix board does on GitHub in one repository: the
 * repository of the release lines, and in the security mode also the
 * security repository, the embargo repository and the patch repositories.
 */
export interface HotfixGithub extends StatusGithub, ReleaseGithub {
  branchExists(branch: string): Promise<boolean>;
  comment(issue: number, body: string): Promise<{ url: string }>;
  /** Makes `branch` from the head of `from` as a linked branch of the issue, when the branch does not exist yet. */
  linkedBranch(issue: LinkedIssue, branch: string, from: string): Promise<LinkedBranchResult>;
  compare(base: string, head: string): Promise<CompareStatus>;
  /** True when the GitHub App can read the repository. */
  canRead(): Promise<boolean>;
  /** The merged pull requests into a branch, with their head branch, and whether the Factory GitHub App opened them. */
  mergedPullRequestsInto(base: string): Promise<Array<{ number: number; head: string; factory: boolean }>>;
}

const LINKED_BRANCH_QUERY = `
  query ($owner: String!, $repo: String!, $issueOwner: String!, $issueRepo: String!, $issue: Int!, $from: String!) {
    repository(owner: $owner, name: $repo) {
      id
      ref(qualifiedName: $from) { target { oid } }
    }
    issueRepository: repository(owner: $issueOwner, name: $issueRepo) {
      issue(number: $issue) { id linkedBranches(first: 50) { nodes { ref { name repository { nameWithOwner } } } } }
    }
  }`;

const CREATE_LINKED_BRANCH = `
  mutation ($repositoryId: ID!, $issueId: ID!, $oid: GitObjectID!, $name: String!) {
    createLinkedBranch(input: { repositoryId: $repositoryId, issueId: $issueId, oid: $oid, name: $name }) {
      linkedBranch { ref { name target { oid } } }
    }
  }`;

interface LinkedBranchData {
  repository: { id: string; ref: { target: { oid: string } } | null } | null;
  issueRepository: {
    issue: { id: string; linkedBranches: { nodes: Array<{ ref: { name: string; repository: { nameWithOwner: string } } | null }> } } | null;
  } | null;
}

/** True when GitHub answered that the thing does not exist. */
export function notFound(error: unknown): boolean {
  const status = (error as { status?: number }).status;
  return status === 404 || status === 410;
}

/** A new installation client each time: an installation token expires after one hour. */
export function clientFor(app: App, owner: string): () => Promise<Octokit> {
  return async () => {
    const { data } = await app.getAppOctokit().rest.apps.getOrgInstallation({ org: owner });
    return app.getInstallationOctokit(data.id);
  };
}

function pullState(pull: { state: string; merged_at?: string | null }): HotfixPullRequest['state'] {
  if (pull.merged_at) return 'merged';
  return pull.state === 'open' ? 'open' : 'closed';
}

/**
 * Does the GitHub part of the hotfix board as the Factory GitHub App. The app
 * needs write access to the contents, issues and pull requests of the
 * repository. It never merges a pull request: no method here calls the merge
 * endpoint.
 */
export function githubAppHotfix(app: App, repository: RepositoryRef, appLogin: string): HotfixGithub {
  const client = clientFor(app, repository.owner);
  const repo = { owner: repository.owner, repo: repository.repo };
  const branchExists = async (branch: string): Promise<boolean> => {
    try {
      await (await client()).rest.git.getRef({ ...repo, ref: `heads/${branch}` });
      return true;
    } catch (error) {
      if (notFound(error)) return false;
      throw error;
    }
  };
  return {
    branchExists,
    async getIssue(number) {
      try {
        const { data } = await (await client()).rest.issues.get({ ...repo, issue_number: number });
        if (data.pull_request) return null;
        return {
          number: data.number,
          body: data.body ?? null,
          labels: data.labels.map(label => (typeof label === 'string' ? label : (label.name ?? ''))).filter(Boolean),
        };
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async factoryComments(issue) {
      const octokit = await client();
      const comments = await octokit.paginate(octokit.rest.issues.listComments, { ...repo, issue_number: issue, per_page: 100 });
      return comments.filter(comment => comment.user?.login === appLogin).map(comment => comment.body ?? '');
    },
    async comment(issue, body) {
      const { data } = await (await client()).rest.issues.createComment({ ...repo, issue_number: issue, body });
      return { url: data.html_url };
    },
    async linkedBranch(issue, branch, from) {
      const octokit = await client();
      const issueName = `${issue.repository.owner}/${issue.repository.repo}`;
      const read = () =>
        octokit.graphql<LinkedBranchData>(LINKED_BRANCH_QUERY, {
          owner: repo.owner,
          repo: repo.repo,
          issueOwner: issue.repository.owner,
          issueRepo: issue.repository.repo,
          issue: issue.number,
          from: `refs/heads/${from}`,
        });
      const isLinked = (data: LinkedBranchData) =>
        (data.issueRepository?.issue?.linkedBranches.nodes ?? []).some(
          node => node.ref?.name === branch && node.ref.repository.nameWithOwner.toLowerCase() === `${repo.owner}/${repo.repo}`.toLowerCase(),
        );
      const data = await read();
      const found = data.repository;
      const foundIssue = data.issueRepository?.issue;
      if (!found || !foundIssue) return { status: 'failed', message: `There is no issue #${issue.number} in ${issueName}.` };
      if (await branchExists(branch)) return { status: 'exists', linked: isLinked(data) };
      if (!found.ref) return { status: 'failed', message: `The branch ${from} does not exist in ${repo.owner}/${repo.repo}.` };
      const created = await octokit.graphql<{ createLinkedBranch: { linkedBranch: { ref: { target: { oid: string } } | null } | null } }>(CREATE_LINKED_BRANCH, {
        repositoryId: found.id,
        issueId: foundIssue.id,
        oid: found.ref.target.oid,
        name: branch,
      });
      const sha = created.createLinkedBranch.linkedBranch?.ref?.target.oid;
      if (sha) return { status: 'created', sha };
      // GitHub answers null when it did not link the branch. It can still have made the branch.
      if (await branchExists(branch)) return { status: 'exists', linked: isLinked(await read()) };
      return { status: 'failed', message: `GitHub did not make the linked branch ${branch}.` };
    },
    async compare(base, head) {
      try {
        const { data } = await (await client()).rest.repos.compareCommitsWithBasehead({ ...repo, basehead: `${base}...${head}`, per_page: 1 });
        return data.status;
      } catch (error) {
        // GitHub answers 404 when the repository does not have one of the commits.
        if (notFound(error) || (error as { status?: number }).status === 422) return 'missing';
        throw error;
      }
    },
    async canRead() {
      try {
        await (await client()).rest.repos.get(repo);
        return true;
      } catch (error) {
        if (notFound(error)) return false;
        throw error;
      }
    },
    async mergedPullRequestsInto(base) {
      const octokit = await client();
      const pulls = await octokit.paginate(octokit.rest.pulls.list, { ...repo, base, state: 'closed', per_page: 100 });
      return pulls.filter(pull => pull.merged_at).map(pull => ({ number: pull.number, head: pull.head.ref, factory: pull.user?.login === appLogin }));
    },
    async pullRequestsFrom(head) {
      const octokit = await client();
      const pulls = await octokit.paginate(octokit.rest.pulls.list, { ...repo, head: `${repository.owner}:${head}`, state: 'all', per_page: 100 });
      return pulls.map(pull => ({
        number: pull.number,
        url: pull.html_url,
        state: pullState(pull),
        base: pull.base.ref,
        head: pull.head.ref,
        title: pull.title,
        mergeCommitSha: pull.merged_at ? (pull.merge_commit_sha ?? null) : null,
      }));
    },
    async pullRequestCommits(number) {
      const octokit = await client();
      const commits = await octokit.paginate(octokit.rest.pulls.listCommits, { ...repo, pull_number: number, per_page: 100 });
      return commits.map(commit => ({ sha: commit.sha, message: commit.commit.message }));
    },
    async getCommit(sha) {
      const { data } = await (await client()).rest.git.getCommit({ ...repo, commit_sha: sha });
      return { sha: data.sha, message: data.message, parents: data.parents.map(parent => parent.sha) };
    },
    async branchHead(branch) {
      const { data } = await (await client()).rest.git.getRef({ ...repo, ref: `heads/${branch}` });
      return data.object.sha;
    },
    async fileAt(path, ref) {
      return readFile(await client(), repo, path, ref).then(file => file?.text ?? null);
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
  };
}

export async function readFile(octokit: Octokit, repo: { owner: string; repo: string }, path: string, ref: string): Promise<{ text: string; sha: string } | null> {
  try {
    const { data } = await octokit.rest.repos.getContent({ ...repo, path, ref });
    if (Array.isArray(data) || data.type !== 'file' || !('content' in data)) return null;
    return { text: Buffer.from(data.content, 'base64').toString('utf8'), sha: data.sha };
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}

/** Does the documentation part of a release as the Factory GitHub App. The app needs write access to the contents and pull requests of the repository. */
export function githubAppDocs(app: App, repository: RepositoryRef): DocsGithub {
  const client = clientFor(app, repository.owner);
  const repo = { owner: repository.owner, repo: repository.repo };
  return {
    async defaultBranch() {
      const { data } = await (await client()).rest.repos.get(repo);
      return data.default_branch;
    },
    async branchHead(branch) {
      try {
        const { data } = await (await client()).rest.git.getRef({ ...repo, ref: `heads/${branch}` });
        return data.object.sha;
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async releaseNotesFiles(ref) {
      const { data } = await (await client()).rest.repos.getContent({ ...repo, path: '', ref });
      if (!Array.isArray(data)) return [];
      return data.filter(entry => entry.type === 'dir' && /^v\d/.test(entry.name)).map(entry => `${entry.name}/releases/release-notes.md`);
    },
    async fileAt(path, ref) {
      return readFile(await client(), repo, path, ref);
    },
    async createBranch(branch, sha) {
      await (await client()).rest.git.createRef({ ...repo, ref: `refs/heads/${branch}`, sha });
    },
    async writeFile(path, branch, change) {
      await (await client()).rest.repos.createOrUpdateFileContents({
        ...repo,
        path,
        branch,
        message: change.message,
        sha: change.sha,
        content: Buffer.from(change.text, 'utf8').toString('base64'),
      });
    },
    async openPullRequestFrom(branch) {
      const { data } = await (await client()).rest.pulls.list({ ...repo, head: `${repository.owner}:${branch}`, state: 'open', per_page: 10 });
      const pull = data[0];
      return pull ? { number: pull.number, url: pull.html_url } : null;
    },
    async createPullRequest(pull) {
      const { data } = await (await client()).rest.pulls.create({ ...repo, ...pull });
      return { number: data.number, url: data.html_url };
    },
  };
}
