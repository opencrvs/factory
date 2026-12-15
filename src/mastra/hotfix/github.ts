import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';

import type { RepositoryRef } from './config.ts';
import type { DocsGithub, ReleaseGithub } from './release.ts';
import type { HotfixPullRequest, StatusGithub } from './status.ts';

type App = Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>;
type Octokit = Awaited<ReturnType<App['getInstallationOctokit']>>;

/** Everything that the hotfix board does on GitHub in the repository of the release lines. */
export interface HotfixGithub extends StatusGithub, ReleaseGithub {
  branchExists(branch: string): Promise<boolean>;
  comment(issue: number, body: string): Promise<{ url: string }>;
}

function notFound(error: unknown): boolean {
  const status = (error as { status?: number }).status;
  return status === 404 || status === 410;
}

/** A new installation client each time: an installation token expires after one hour. */
function clientFor(app: App, owner: string): () => Promise<Octokit> {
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
  return {
    async branchExists(branch) {
      try {
        await (await client()).rest.git.getRef({ ...repo, ref: `heads/${branch}` });
        return true;
      } catch (error) {
        if (notFound(error)) return false;
        throw error;
      }
    },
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

async function readFile(octokit: Octokit, repo: { owner: string; repo: string }, path: string, ref: string): Promise<{ text: string; sha: string } | null> {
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
