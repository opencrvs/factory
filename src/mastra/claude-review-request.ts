import type { ApiRoute } from '@mastra/core/server';
import type { FactoryIntegration } from '@mastra/factory';
import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { parseCreatedPullRequest } from '@mastra/factory/integrations/github/session-subscriptions';

import type { PullRequestRef } from './pull-request-labels.ts';

const PULL_REQUEST_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/;

/** The workflow of opencrvs-core (and of its copy opencrvs-embargo) that reviews a pull request with Claude Code. */
export const CLAUDE_REVIEW_WORKFLOW = '.github/workflows/claude-review.yml';

/** The comment that starts the workflow from the default branch. */
export const CLAUDE_REVIEW_COMMENT = '@claude review';

/**
 * The branches of the public pull requests of a security card (see
 * hotfix/security.ts). Their review is public, and it could describe the
 * vulnerability before the release, so the factory does not ask for one.
 */
const DISCLOSURE_BRANCH = /^security\//;

type PostToolObserverArgs = Parameters<NonNullable<FactoryIntegration['postToolObserver']>>[0];

export interface ReviewedPullRequest {
  base: string;
  head: string;
  /** The default branch of the repository. */
  defaultBranch: string;
}

/** What the integration does on GitHub. githubAppClaudeReviewRequest() does it as the Factory GitHub App. */
export interface ClaudeReviewGithub {
  pullRequest(ref: PullRequestRef): Promise<ReviewedPullRequest>;
  /** True when the file is on the branch. */
  hasFile(ref: Pick<PullRequestRef, 'owner' | 'repo'>, path: string, branch: string): Promise<boolean>;
  comment(ref: PullRequestRef, body: string): Promise<void>;
}

/**
 * Asks Claude Code to review each pull request that an agent opens into a
 * branch that does not have the workflow claude-review.yml.
 *
 * GitHub runs a `pull_request` workflow from the files of the pull request,
 * and the release branches of opencrvs-core and opencrvs-embargo do not have
 * claude-review.yml. So a pull request into a release line gets no Claude
 * review on its own. The comment "@claude review" runs the workflow from the
 * default branch, which has it, and the workflow lets the Factory GitHub App
 * start it (`allowed_bots`).
 *
 * The security cards of the hotfix board need this most: Factory cannot
 * review their pull requests in opencrvs-embargo (see boards/hotfix.ts), so
 * Claude Code and people review them.
 */
export class ClaudeReviewRequestIntegration implements FactoryIntegration {
  readonly id = 'claude-review-request';
  readonly #github: ClaudeReviewGithub;

  constructor(options: { github: ClaudeReviewGithub }) {
    this.#github = options.github;
  }

  routes(): ApiRoute[] {
    return [];
  }

  async postToolObserver({ toolContext }: PostToolObserverArgs): Promise<void> {
    const url = parseCreatedPullRequest(toolContext);
    const [, owner, repo, number] = (url && PULL_REQUEST_URL.exec(url)) || [];
    if (!owner || !repo || !number) return;
    const ref = { owner, repo, number: Number(number) };
    const name = `${owner}/${repo}#${number}`;
    try {
      const pull = await this.#github.pullRequest(ref);
      // The pull_request event starts the review of a pull request into the default branch.
      if (pull.base === pull.defaultBranch) return;
      if (DISCLOSURE_BRANCH.test(pull.head)) return;
      // The base branch has the workflow, so the pull_request event starts it.
      if (await this.#github.hasFile(ref, CLAUDE_REVIEW_WORKFLOW, pull.base)) return;
      // The repository has no Claude review.
      if (!(await this.#github.hasFile(ref, CLAUDE_REVIEW_WORKFLOW, pull.defaultBranch))) return;
      await this.#github.comment(ref, CLAUDE_REVIEW_COMMENT);
      console.info(`[claude-review-request] Asked for a Claude review of ${name}, because ${pull.base} has no ${CLAUDE_REVIEW_WORKFLOW}.`);
    } catch (error) {
      // The agent opened the pull request. A missing review request must not stop its work.
      console.warn(`[claude-review-request] Could not ask for a Claude review of ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  diagnostics(): Record<string, unknown> {
    return { configured: true, workflow: CLAUDE_REVIEW_WORKFLOW };
  }
}

/** Does the GitHub part of the integration as the Factory GitHub App. */
export function githubAppClaudeReviewRequest(app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>): ClaudeReviewGithub {
  // A new installation client each time: an installation token expires after one hour.
  const client = async ({ owner, repo }: Pick<PullRequestRef, 'owner' | 'repo'>) => {
    const { data } = await app.getAppOctokit().rest.apps.getRepoInstallation({ owner, repo });
    return app.getInstallationOctokit(data.id);
  };
  return {
    async pullRequest({ owner, repo, number }) {
      const { data } = await (await client({ owner, repo })).rest.pulls.get({ owner, repo, pull_number: number });
      return { base: data.base.ref, head: data.head.ref, defaultBranch: data.base.repo.default_branch };
    },
    async hasFile({ owner, repo }, path, branch) {
      try {
        await (await client({ owner, repo })).rest.repos.getContent({ owner, repo, path, ref: branch });
        return true;
      } catch (error) {
        if ((error as { status?: number }).status === 404) return false;
        throw error;
      }
    },
    async comment({ owner, repo, number }, body) {
      await (await client({ owner, repo })).rest.issues.createComment({ owner, repo, issue_number: number, body });
    },
  };
}
