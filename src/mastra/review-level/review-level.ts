import type { ApiRoute } from '@mastra/core/server';
import { MastraWorker } from '@mastra/core/worker';
import type { FactoryIntegration } from '@mastra/factory';
import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';

import { decide, firstAddedLine, parseReviewers, statedLevel, withCallout, type ChangedFile, type Decision, type Review } from './decide.ts';
import { LEVELS, type RiskMap } from './risk-map.ts';

/** The name of the commit status. Branch protection can require it. */
export const STATUS_CONTEXT = 'Review level';
const DEFAULT_INTERVAL_MS = 2 * 60_000;
const REVIEWERS_TTL_MS = 60 * 60_000;
/** After GitHub refuses a status, the worker tries again after this time, in case the app got the permission. */
const STATUS_RETRY_MS = 60 * 60_000;
/** A pull request that did not change is checked again after this time, in case a change did not show in its `updatedAt`. */
const RECHECK_MS = 30 * 60_000;
const MAX_STATUS_DESCRIPTION = 140;
/** Marks the review comments that the worker posts. */
const COMMENT_MARKER = '<!-- factory-review-level -->';

export interface OpenPullRequest {
  number: number;
  url: string;
  author: string;
  headSha: string;
  body: string | null;
  labels: string[];
  /** Changes when the pull request, its labels or its reviews change. */
  updatedAt: string;
}

/** What the worker does on GitHub. githubAppReviewLevel() does it as the Factory GitHub App. */
export interface ReviewLevelGithub {
  openPullRequests(): Promise<OpenPullRequest[]>;
  files(number: number): Promise<ChangedFile[]>;
  reviews(number: number): Promise<Review[]>;
  /** The text of `.github/workflows/claude-review.yml` on the default branch. */
  claudeReviewWorkflow(): Promise<string>;
  setBody(number: number, body: string): Promise<void>;
  /** The review comments on the lines of the diff. */
  reviewComments(number: number): Promise<Array<{ path: string; user: string }>>;
  /** Posts one review of the type "Comment" with a comment on each line. */
  commentOnLines(number: number, headSha: string, comments: Array<{ path: string; line: number; body: string }>): Promise<void>;
  /** Throws an error with `status: 403` when the app cannot write commit statuses. */
  setStatus(sha: string, status: { state: 'success' | 'failure'; description: string }): Promise<void>;
}

export interface ReviewLevelOptions {
  github: ReviewLevelGithub;
  /** The issue author of the Factory GitHub App, for example `opencrvs-factory[bot]`. */
  appLogin: string;
  map: RiskMap;
  sections: readonly string[];
  intervalMs?: number;
  /** For tests. */
  now?: () => number;
}

/**
 * Gives each open pull request of the Factory GitHub App in opencrvs-core a
 * review level (see risk-map.ts and decide.ts). A worker looks every few
 * minutes:
 * - It writes the callout of the level at the top of the description when
 *   the callout is missing, or gives a lower level than the changed files
 *   need. It never lowers the level.
 * - It makes sure that each changed file in an area of the risk map has a
 *   review comment of the app on its lines. The build agent posts them with
 *   the reason. For a file that has none, the worker comments on the first
 *   changed line with the reason of the area.
 * - It sets the commit status "Review level", which fails while the pull
 *   request is not ready to merge, when the app may write commit statuses.
 */
export class ReviewLevelIntegration implements FactoryIntegration {
  readonly id = 'review-level';
  readonly #options: ReviewLevelOptions;

  constructor(options: ReviewLevelOptions) {
    this.#options = options;
  }

  routes(): ApiRoute[] {
    return [];
  }

  workers(): MastraWorker[] {
    return [new ReviewLevelWorker(createReviewLevelSweep(this.#options), this.#options.intervalMs ?? DEFAULT_INTERVAL_MS)];
  }

  diagnostics(): Record<string, unknown> {
    return { configured: true, appLogin: this.#options.appLogin, statusContext: STATUS_CONTEXT, areas: this.#options.map.areas.length };
  }
}

/** One look at the open pull requests. Returns what it changed, for tests and the log. */
export function createReviewLevelSweep(options: ReviewLevelOptions): () => Promise<string[]> {
  const now = options.now ?? Date.now;
  const seen = new Map<number, { key: string; at: number }>();
  let reviewers: { list: string[]; at: number } | undefined;
  let statusRefusedAt: number | undefined;

  async function currentReviewers(): Promise<string[]> {
    if (!reviewers || now() - reviewers.at > REVIEWERS_TTL_MS) {
      reviewers = { list: parseReviewers(await options.github.claudeReviewWorkflow()), at: now() };
    }
    return reviewers.list;
  }

  return async () => {
    const changes: string[] = [];
    const open = (await options.github.openPullRequests()).filter(pullRequest => pullRequest.author === options.appLogin);
    for (const number of seen.keys()) if (!open.some(pullRequest => pullRequest.number === number)) seen.delete(number);

    for (const pullRequest of open) {
      const statusAllowed = statusRefusedAt === undefined || now() - statusRefusedAt > STATUS_RETRY_MS;
      // A pull request that did not change since the last look keeps its result for a while.
      const key = `${pullRequest.headSha}|${pullRequest.updatedAt}|${statusAllowed}`;
      const last = seen.get(pullRequest.number);
      if (last?.key === key && now() - last.at < RECHECK_MS) continue;
      try {
        const files = await options.github.files(pullRequest.number);
        const decision = decide({
          files,
          body: pullRequest.body,
          labels: pullRequest.labels,
          reviews: await options.github.reviews(pullRequest.number),
          map: options.map,
          sections: options.sections,
          reviewers: await currentReviewers(),
        });
        changes.push(...(await applyCallout(options.github, pullRequest, decision)));
        changes.push(...(await applyComments(options.github, options.appLogin, pullRequest, decision, files)));
        if (statusAllowed) {
          try {
            await options.github.setStatus(pullRequest.headSha, statusOf(decision));
            changes.push(`#${pullRequest.number}: status ${statusOf(decision).state}`);
            statusRefusedAt = undefined;
          } catch (error) {
            if ((error as { status?: number }).status !== 403) throw error;
            statusRefusedAt = now();
            console.warn(
              `[review-level] GitHub refused the commit status "${STATUS_CONTEXT}". Give the GitHub App the permission "Commit statuses: Read and write". Until then, it writes only the callout and the review comments.`,
            );
          }
        }
        const statusWritten = statusAllowed && statusRefusedAt === undefined;
        seen.set(pullRequest.number, { key: `${pullRequest.headSha}|${pullRequest.updatedAt}|${statusWritten}`, at: now() });
      } catch (error) {
        // The next look tries this pull request again.
        console.warn(`[review-level] Could not check ${pullRequest.url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const change of changes) console.info(`[review-level] ${change}`);
    return changes;
  };
}

/** Writes the callout when it is missing, lower than the level, or in the old first-line format. */
async function applyCallout(github: ReviewLevelGithub, pullRequest: OpenPullRequest, decision: Decision): Promise<string[]> {
  const stated = statedLevel(pullRequest.body);
  if (stated?.format === 'callout' && LEVELS.indexOf(stated.level) >= LEVELS.indexOf(decision.level)) return [];
  await github.setBody(pullRequest.number, withCallout(pullRequest.body, decision.level, fullReason(decision)));
  return [`#${pullRequest.number}: wrote the callout ${decision.level}${stated ? ` (it was ${stated.level}, ${stated.format})` : ''}`];
}

/** The reason in the review:full callout, from the first review:full reason. */
function fullReason(decision: Decision): string {
  const reason = decision.reasons.find(text => text.startsWith('review:full: '));
  return reason ? reason.replace(/^review:full: /, '').replace(/ Files: .*$/, '') : '';
}

/** Comments on the first changed line of each risky file that has no review comment of the app. */
async function applyComments(
  github: ReviewLevelGithub,
  appLogin: string,
  pullRequest: OpenPullRequest,
  decision: Decision,
  files: readonly ChangedFile[],
): Promise<string[]> {
  if (decision.risky.length === 0) return [];
  const commented = new Set((await github.reviewComments(pullRequest.number)).filter(({ user }) => user === appLogin).map(({ path }) => path));
  const comments = decision.risky.flatMap(({ filename, area }) => {
    if (commented.has(filename)) return [];
    const line = firstAddedLine(files.find(file => file.filename === filename)?.patch);
    if (line === null) return [];
    const body = `${COMMENT_MARKER}\n**Read this change** (${area.level}, ${area.name}). ${area.reason}`;
    return [{ path: filename, line, body }];
  });
  if (comments.length === 0) return [];
  await github.commentOnLines(pullRequest.number, pullRequest.headSha, comments);
  return comments.map(({ path, line }) => `#${pullRequest.number}: commented on ${path}:${line}`);
}

/** The commit status. GitHub keeps at most 140 characters of its description. */
export function statusOf(decision: Decision): { state: 'success' | 'failure'; description: string } {
  if (decision.failures.length === 0) return { state: 'success', description: `${decision.level}: ready to merge` };
  const more = decision.failures.length > 1 ? ` (and ${decision.failures.length - 1} more)` : '';
  const text = `${decision.level}: ${decision.failures[0]}`;
  const room = MAX_STATUS_DESCRIPTION - more.length;
  return { state: 'failure', description: `${text.length > room ? `${text.slice(0, room - 1)}…` : text}${more}` };
}

/** Runs the sweep every `intervalMs`. Factory runs one replica, so it needs no lease. */
export class ReviewLevelWorker extends MastraWorker {
  readonly name = 'review-level';
  readonly #sweep: () => Promise<unknown>;
  readonly #intervalMs: number;
  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(sweep: () => Promise<unknown>, intervalMs: number) {
    super();
    this.#sweep = sweep;
    this.#intervalMs = intervalMs;
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#inFlight;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  /** Runs one sweep. For tests and for the timer. */
  async tick(): Promise<void> {
    try {
      await this.#sweep();
    } catch (error) {
      console.warn(`[review-level] The sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #schedule(delayMs: number): void {
    if (!this.#running) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#inFlight = this.tick().finally(() => {
        this.#inFlight = undefined;
        this.#schedule(this.#intervalMs);
      });
    }, delayMs);
    this.#timer.unref?.();
  }
}

/**
 * Does the GitHub part of the worker as the Factory GitHub App, in one
 * repository. The app needs write access to the pull requests and, for the
 * status, "Commit statuses: Read and write".
 */
export function githubAppReviewLevel(
  app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>,
  repository: { owner: string; repo: string },
): ReviewLevelGithub {
  // A new installation client each time: an installation token expires after one hour.
  async function client() {
    const { data } = await app.getAppOctokit().rest.apps.getOrgInstallation({ org: repository.owner });
    return app.getInstallationOctokit(data.id);
  }
  return {
    async openPullRequests() {
      const octokit = await client();
      const pulls = await octokit.paginate(octokit.rest.pulls.list, { ...repository, state: 'open', per_page: 100 });
      return pulls.map(pull => ({
        number: pull.number,
        url: pull.html_url,
        author: pull.user?.login ?? '',
        headSha: pull.head.sha,
        body: pull.body,
        labels: pull.labels.map(label => (typeof label === 'string' ? label : (label.name ?? ''))),
        updatedAt: pull.updated_at,
      }));
    },
    async files(number) {
      const octokit = await client();
      const files = await octokit.paginate(octokit.rest.pulls.listFiles, { ...repository, pull_number: number, per_page: 100 });
      return files.map(({ filename, additions, deletions, patch }) => ({ filename, additions, deletions, ...(patch ? { patch } : {}) }));
    },
    async reviews(number) {
      const octokit = await client();
      const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, { ...repository, pull_number: number, per_page: 100 });
      return reviews.map(review => ({ user: review.user?.login ?? '', state: review.state, submittedAt: review.submitted_at ?? '' }));
    },
    async claudeReviewWorkflow() {
      const { data } = await (await client()).rest.repos.getContent({ ...repository, path: '.github/workflows/claude-review.yml' });
      if (Array.isArray(data) || !('content' in data)) throw new Error('.github/workflows/claude-review.yml is not a file.');
      return Buffer.from(data.content, 'base64').toString('utf8');
    },
    async setBody(number, body) {
      await (await client()).rest.pulls.update({ ...repository, pull_number: number, body });
    },
    async reviewComments(number) {
      const octokit = await client();
      const comments = await octokit.paginate(octokit.rest.pulls.listReviewComments, { ...repository, pull_number: number, per_page: 100 });
      return comments.map(comment => ({ path: comment.path, user: comment.user?.login ?? '' }));
    },
    async commentOnLines(number, headSha, comments) {
      await (await client()).rest.pulls.createReview({
        ...repository,
        pull_number: number,
        commit_id: headSha,
        event: 'COMMENT',
        body: 'The factory marks the changes in the areas of the risk map. Read these lines first.',
        comments: comments.map(comment => ({ ...comment, side: 'RIGHT' as const })),
      });
    },
    async setStatus(sha, status) {
      await (await client()).rest.repos.createCommitStatus({ ...repository, sha, context: STATUS_CONTEXT, ...status });
    },
  };
}
