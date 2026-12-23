import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { createTool } from '@mastra/core/tools';
import type { FactoryIntegration, IntegrationTools } from '@mastra/factory';
import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { getFactorySessionAddress } from '@mastra/factory/rules/binding-context';
import { z } from 'zod';

const PULL_REQUEST_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const WORKOS_USER_ID = /^user_[A-Za-z0-9]+$/;
/** Factory writes this audit event when a person approves a parked run, such as a plan, from the card or the attention list. */
export const RUN_APPROVED = 'factory.run.approved';
const AUDIT_PAGE_SIZE = 100;
const AUDIT_MAX_PAGES = 10;
const WORKOS_TIMEOUT_MS = 10_000;

/**
 * The parts of Factory's storage that the tool reads. The real types are
 * WorkItemsStorage and AuditStorage in `@mastra/factory`. They are not a
 * public API, so a Factory upgrade can change them.
 */
export interface CardStore {
  findActiveRunBindingForSession(input: {
    orgId: string;
    factoryProjectId: string;
    sessionId: string;
  }): Promise<{ workItemId: string; branch: string } | null>;
  get(input: { orgId: string; id: string }): Promise<Card | null>;
}

export interface Card {
  id: string;
  createdAt: Date;
  stageHistory: Array<{ stage: string; enteredAt: string; by: string }>;
  sessions: Record<string, { startedBy: string }>;
  /** The issue or pull request of the card. */
  workItem?: { labels: string[]; author: string | null; url: string | null };
}

export interface AuditLog {
  list(input: {
    orgId: string;
    factoryProjectId?: string;
    actions?: string[];
    before?: string;
    limit?: number;
  }): Promise<{ events: AuditEvent[]; nextCursor?: string }>;
}

export interface AuditEvent {
  actorId: string;
  action: string;
  targets: Array<{ type: string; id: string }>;
  metadata: Record<string, unknown>;
  occurredAt: Date;
}

export interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

export interface PullRequest {
  /** `owner/repo` of the head branch. */
  headRepository: string | null;
  headBranch: string;
  state: string;
  body: string | null;
  author: string | null;
}

/** What the tool does on GitHub. githubAppReviewer() does it as the Factory GitHub App. */
export interface ReviewerGithub {
  getPullRequest(ref: PullRequestRef): Promise<PullRequest>;
  setBody(ref: PullRequestRef, body: string): Promise<void>;
  requestReview(ref: PullRequestRef, login: string): Promise<void>;
  loginForAccountId(ref: PullRequestRef, accountId: number): Promise<string | null>;
}

export interface SessionAddress {
  orgId: string;
  factoryProjectId: string;
  sessionId: string;
}

export interface ApproverReviewOptions {
  /** Factory registers its storage domains in prepare(), so the tool gets them when it runs. */
  cards: () => CardStore;
  audit: () => AuditLog;
  github: ReviewerGithub;
  /** WorkOS user id to GitHub login. These logins come before the WorkOS lookup. */
  githubLogins?: ReadonlyMap<string, string>;
  /** Lets the tool find the GitHub account of a person who signs in to Factory with GitHub. */
  workosApiKey?: string;
  /**
   * Tells a card from an automated input. When no person moved or approved
   * such a card, the tool asks nobody: claude-review in opencrvs-core picks
   * the reviewers of the pull requests of the Factory GitHub App.
   */
  isAutomated?: (workItem: NonNullable<Card['workItem']>) => boolean;
  /** For tests. */
  sessionAddress?: (requestContext: RequestContext | undefined) => SessionAddress | null;
  /** For tests. */
  fetch?: typeof fetch;
}

/** The person who gets the review request, and the last thing they did on the card. */
export type Approver =
  | { userId: string; at: string; did: 'approved'; toolName?: string }
  | { userId: string; at: string; did: 'moved'; stage: string }
  | { userId: string; at: string; did: 'started' };

interface ReviewResult {
  requested: boolean;
  login?: string;
  message: string;
}

/**
 * Lets the build agent ask a person to review the pull request that it opened.
 * The person is the last one who moved the card on the board or approved a run
 * on it. That is usually the person who approved the plan and sent the card to
 * Building.
 *
 * Factory does not record who approves a plan in the session chat. It records
 * who moves a card, and who approves a run from the card or the attention list.
 * The tool uses these records. It does not take the person from the agent, so a
 * prompt in an issue cannot change who gets the request.
 */
export class ApproverReviewIntegration implements FactoryIntegration {
  readonly id = 'approver-review';
  readonly #tools: IntegrationTools;
  readonly #listedLogins: number;
  readonly #workosLookup: boolean;

  constructor(options: ApproverReviewOptions) {
    this.#listedLogins = options.githubLogins?.size ?? 0;
    this.#workosLookup = Boolean(options.workosApiKey);
    this.#tools = { request_review_from_approver: createApproverReviewTool(options) };
  }

  routes(): ApiRoute[] {
    return [];
  }

  async agentTools(): Promise<IntegrationTools> {
    return this.#tools;
  }

  /** Goes into Factory's startup log, so it must not contain the WorkOS key. */
  diagnostics(): Record<string, unknown> {
    return { configured: true, listedLogins: this.#listedLogins, workosLookup: this.#workosLookup, tools: Object.keys(this.#tools) };
  }
}

export function createApproverReviewTool(options: ApproverReviewOptions) {
  const sessionAddress = options.sessionAddress ?? getFactorySessionAddress;
  const githubLogin = createGithubLoginLookup({
    githubLogins: options.githubLogins,
    workosApiKey: options.workosApiKey,
    fetch: options.fetch,
    loginForAccountId: (ref, accountId) => options.github.loginForAccountId(ref, accountId),
  });

  return createTool({
    id: 'request_review_from_approver',
    description: [
      'Ask a person to review the pull request that you opened for this Factory card.',
      'Call it once, right after you open the pull request with source_control_create_change_request, before you move the card.',
      'The tool finds the person itself: the last person who moved the card on the board or approved a run on it, usually the person who approved the plan.',
      'It mentions the person in the pull request description and requests their review as the Factory GitHub App.',
      'If it cannot request the review, put its message in your handoff.',
    ].join(' '),
    inputSchema: z.object({
      pullRequestUrl: z
        .string()
        .regex(PULL_REQUEST_URL, 'Must be a GitHub pull request URL.')
        .describe('The pull request that you opened from your work branch, for example https://github.com/opencrvs/opencrvs-core/pull/123.'),
    }),
    outputSchema: z.object({ requested: z.boolean(), login: z.string().optional(), message: z.string() }),
    execute: async ({ pullRequestUrl }, context): Promise<ReviewResult> => {
      const [, owner, repo, number] = PULL_REQUEST_URL.exec(pullRequestUrl) ?? [];
      if (!owner || !repo || !number) return { requested: false, message: 'pullRequestUrl must be a GitHub pull request URL.' };
      const ref = { owner, repo, number: Number(number) };
      const name = `${owner}/${repo}#${number}`;

      const address = sessionAddress(context?.requestContext);
      if (!address) return { requested: false, message: 'This session does not work on a Factory card, so there is no approver.' };

      try {
        const cards = options.cards();
        const binding = await cards.findActiveRunBindingForSession(address);
        const card = binding ? await cards.get({ orgId: address.orgId, id: binding.workItemId }) : null;
        if (!binding || !card) return { requested: false, message: 'This session has no active Factory card, so there is no approver.' };

        const pullRequest = await options.github.getPullRequest(ref);
        if (pullRequest.headRepository?.toLowerCase() !== `${owner}/${repo}`.toLowerCase() || pullRequest.headBranch !== binding.branch) {
          return { requested: false, message: `${name} is not from your work branch ${binding.branch}. Call the tool only for the pull request that you opened.` };
        }
        if (pullRequest.state !== 'open') return { requested: false, message: `${name} is not open.` };

        const approver = findApprover(card, await approvalsOf(options.audit(), address, card));
        if (!approver && card.workItem && options.isAutomated?.(card.workItem)) {
          return {
            requested: false,
            message: 'This card is from an automated input, and no person moved it. claude-review picks the reviewers of Factory pull requests, so you need not ask for a reviewer.',
          };
        }
        if (!approver) {
          return { requested: false, message: 'No person moved this card or approved a run on it. Say in your handoff that the pull request needs a reviewer.' };
        }

        const login = await githubLogin(ref, approver.userId);
        if (!login) {
          console.warn(`[approver-review] No GitHub login for Factory user ${approver.userId}, for ${name}.`);
          return {
            requested: false,
            message: `Factory does not know the GitHub login of the approver (Factory user ${approver.userId}). Say in your handoff that the pull request needs a reviewer, and that an admin can add "${approver.userId}=<GitHub login>" to FACTORY_GITHUB_LOGINS.`,
          };
        }

        // Mention the person first. The mention notifies them also when GitHub refuses the review request.
        if (!mentions(pullRequest.body, login)) await options.github.setBody(ref, withLine(pullRequest.body, approverLine(login, approver)));
        if (pullRequest.author?.toLowerCase() === login.toLowerCase()) {
          return { requested: false, login, message: `@${login} opened ${name}, so GitHub cannot request their review. The description mentions them.` };
        }
        try {
          await options.github.requestReview(ref, login);
        } catch (error) {
          const reason = reasonOf(error);
          console.warn(`[approver-review] GitHub refused the review request for @${login} on ${name}: ${reason}`);
          return {
            requested: false,
            login,
            message: `The description of ${name} now mentions @${login}, but GitHub refused the review request (${reason}). Say this in your handoff.`,
          };
        }
        return { requested: true, login, message: `Requested a review of ${name} from @${login}, and mentioned them in the description.` };
      } catch (error) {
        const reason = reasonOf(error);
        console.warn(`[approver-review] Could not request a review of ${name}: ${reason}`);
        return { requested: false, message: `Could not request a review (${reason}). Say in your handoff that the pull request needs a reviewer.` };
      }
    },
  });
}

export interface GithubLoginLookupOptions {
  /** WorkOS user id to GitHub login. These logins come before the WorkOS lookup. */
  githubLogins?: ReadonlyMap<string, string>;
  /** Lets the lookup find the GitHub account of a person who signs in to Factory with GitHub. */
  workosApiKey?: string;
  /** Reads the login of a GitHub account id. The repository of `ref` gives the installation of the app. */
  loginForAccountId(ref: PullRequestRef, accountId: number): Promise<string | null>;
  /** For tests. */
  fetch?: typeof fetch;
}

/**
 * Finds the GitHub login of a Factory user: first in FACTORY_GITHUB_LOGINS,
 * then in the GitHub identity of the person in WorkOS. Returns null when
 * neither knows it. Throws when WorkOS fails.
 */
export function createGithubLoginLookup(options: GithubLoginLookupOptions): (ref: PullRequestRef, userId: string) => Promise<string | null> {
  const request = options.fetch ?? fetch;
  const listedLogins = options.githubLogins ?? new Map<string, string>();
  return async (ref, userId) => {
    const listed = listedLogins.get(userId);
    if (listed) return listed;
    if (!options.workosApiKey) return null;
    const response = await request(`https://api.workos.com/user_management/users/${encodeURIComponent(userId)}/identities`, {
      headers: { authorization: `Bearer ${options.workosApiKey}` },
      signal: AbortSignal.timeout(WORKOS_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`WorkOS answered HTTP ${response.status}`);
    const body = (await response.json()) as unknown;
    const identities = Array.isArray(body) ? body : (body as { data?: unknown })?.data;
    if (!Array.isArray(identities)) return null;
    const github = identities.find(
      (identity): identity is { idp_id: string } =>
        typeof identity?.provider === 'string' &&
        identity.provider.toLowerCase() === 'githuboauth' &&
        typeof identity.idp_id === 'string' &&
        /^\d+$/.test(identity.idp_id),
    );
    return github ? options.loginForAccountId(ref, Number(github.idp_id)) : null;
  };
}

/**
 * The last person who did something on the card: moved it, or approved a run
 * on it. When no person did, the person who started the card's session.
 */
export function findApprover(card: Card, approvals: AuditEvent[]): Approver | null {
  const done: Approver[] = [];
  for (const entry of card.stageHistory) {
    if (isPerson(entry.by)) done.push({ userId: entry.by, at: entry.enteredAt, did: 'moved', stage: entry.stage });
  }
  for (const event of approvals) {
    if (event.action !== RUN_APPROVED || !isPerson(event.actorId)) continue;
    if (!event.targets.some(target => target.type === 'work_item' && target.id === card.id)) continue;
    const toolName = typeof event.metadata.toolName === 'string' ? event.metadata.toolName : undefined;
    done.push({ userId: event.actorId, at: new Date(event.occurredAt).toISOString(), did: 'approved', ...(toolName ? { toolName } : {}) });
  }
  const last = done.reduce<Approver | null>((latest, next) => (!latest || Date.parse(next.at) >= Date.parse(latest.at) ? next : latest), null);
  if (last) return last;

  const starter = Object.values(card.sessions).find(session => isPerson(session.startedBy));
  return starter ? { userId: starter.startedBy, at: card.createdAt.toISOString(), did: 'started' } : null;
}

/**
 * People sign in to this Factory with WorkOS, so a person's actor id is a
 * WorkOS user id. Agents and automation use ids such as `agent:…`,
 * `github:…` or `factory-rule-dispatcher`. Factory's own isHumanActorId is
 * not exported since 0.32.0.
 */
export function isPerson(actorId: string | undefined): actorId is string {
  return WORKOS_USER_ID.test(actorId ?? '');
}

/** The run approvals in the project, newest first, back to the time when the card was made. */
export async function approvalsOf(audit: AuditLog, address: SessionAddress, card: Pick<Card, 'createdAt'>): Promise<AuditEvent[]> {
  const events: AuditEvent[] = [];
  let before: string | undefined;
  for (let page = 0; page < AUDIT_MAX_PAGES; page++) {
    const result = await audit.list({
      orgId: address.orgId,
      factoryProjectId: address.factoryProjectId,
      actions: [RUN_APPROVED],
      limit: AUDIT_PAGE_SIZE,
      ...(before ? { before } : {}),
    });
    events.push(...result.events);
    const oldest = result.events.at(-1);
    if (!result.nextCursor || !oldest || new Date(oldest.occurredAt) < card.createdAt) break;
    before = result.nextCursor;
  }
  return events;
}

function approverLine(login: string, approver: Approver): string {
  switch (approver.did) {
    case 'approved':
      return approver.toolName === 'submit_plan'
        ? `Reviewer: @${login}, who approved the plan in Factory.`
        : `Reviewer: @${login}, who approved the Factory run.`;
    case 'moved':
      return `Reviewer: @${login}, who moved the Factory card to the \`${approver.stage}\` phase.`;
    case 'started':
      return `Reviewer: @${login}, who started the Factory session.`;
  }
}

function mentions(body: string | null, login: string): boolean {
  return new RegExp(`@${login}(?![\\w-])`, 'i').test(body ?? '');
}

function withLine(body: string | null, line: string): string {
  const text = (body ?? '').trimEnd();
  return text ? `${text}\n\n${line}` : line;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads FACTORY_GITHUB_LOGINS: WorkOS user ids and GitHub logins, such as
 * `user_01ABC=octocat, user_01DEF=hubot`. Use the user id, not the email
 * address, because the deployment config is public.
 */
export function parseGithubLogins(raw: string | undefined): Map<string, string> {
  const logins = new Map<string, string>();
  for (const entry of (raw ?? '').split(/[\s,]+/).filter(Boolean)) {
    const [userId, login, ...rest] = entry.split('=');
    if (!userId || !login || rest.length > 0 || !WORKOS_USER_ID.test(userId) || !GITHUB_LOGIN.test(login)) {
      throw new Error(`FACTORY_GITHUB_LOGINS has an incorrect entry "${entry}". Use <WorkOS user id>=<GitHub login>, for example user_01ABC=octocat.`);
    }
    logins.set(userId, login);
  }
  return logins;
}

/** Does the GitHub part of the tool as the Factory GitHub App. */
export function githubAppReviewer(app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>): ReviewerGithub {
  // A new installation client each time: an installation token expires after one hour.
  async function client({ owner, repo }: PullRequestRef) {
    const { data } = await app.getAppOctokit().rest.apps.getRepoInstallation({ owner, repo });
    return app.getInstallationOctokit(data.id);
  }
  return {
    async getPullRequest(ref) {
      const { data } = await (await client(ref)).rest.pulls.get({ owner: ref.owner, repo: ref.repo, pull_number: ref.number });
      return {
        headRepository: data.head.repo?.full_name ?? null,
        headBranch: data.head.ref,
        state: data.state,
        body: data.body,
        author: data.user?.login ?? null,
      };
    },
    async setBody(ref, body) {
      await (await client(ref)).rest.pulls.update({ owner: ref.owner, repo: ref.repo, pull_number: ref.number, body });
    },
    async requestReview(ref, login) {
      await (await client(ref)).rest.pulls.requestReviewers({ owner: ref.owner, repo: ref.repo, pull_number: ref.number, reviewers: [login] });
    },
    async loginForAccountId(ref, accountId) {
      const { data } = await (await client(ref)).request('GET /user/{account_id}', { account_id: accountId });
      return data.login ?? null;
    },
  };
}
