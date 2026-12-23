import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import type { FactoryIntegration } from '@mastra/factory';
import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { parseCreatedPullRequest } from '@mastra/factory/integrations/github/session-subscriptions';
import { getFactorySessionAddress } from '@mastra/factory/rules/binding-context';

import {
  approvalsOf,
  createGithubLoginLookup,
  isPerson,
  RUN_APPROVED,
  type AuditEvent,
  type AuditLog,
  type Card,
  type CardStore,
  type PullRequestRef,
  type SessionAddress,
} from './approver-review.ts';

const PULL_REQUEST_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/;
const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)\/?$/;
/** Factory moves a card into intake a few seconds after the label event. A label added in this time after the card was made still counts as the label that brought the card in. */
const INTAKE_DELAY_MS = 5 * 60_000;
/**
 * The tools of the release and hotfix boards that open the release notes
 * pull request themselves, with the GitHub App. Their result has
 * `releaseNotes` (or is the release notes result) with the status `opened`
 * or `updated` and the url of the pull request.
 */
const RELEASE_NOTES_TOOLS = new Set(['release_publish', 'hotfix_release', 'hotfix_release_notes']);

type PostToolObserverArgs = Parameters<NonNullable<FactoryIntegration['postToolObserver']>>[0];

export interface LabelEvent {
  label: string;
  actor: string;
  /** `User` for a person, `Bot` for an app. */
  actorType: string;
  at: string;
}

/** What the integration does on GitHub. githubAppPullRequestAssignee() does it as the Factory GitHub App. */
export interface AssigneeGithub {
  /** The `labeled` events of an issue or pull request, oldest first. */
  labelEvents(issue: PullRequestRef): Promise<LabelEvent[]>;
  /** Adds the assignee and returns the assignees that the pull request has after. GitHub drops a login that has no access to the repository. */
  assign(ref: PullRequestRef, login: string): Promise<string[]>;
  loginForAccountId(ref: PullRequestRef, accountId: number): Promise<string | null>;
}

export interface PullRequestAssigneeOptions {
  /** Factory registers its storage domains in prepare(), so the integration gets them when a tool runs. */
  cards: () => CardStore;
  audit: () => AuditLog;
  github: AssigneeGithub;
  /** WorkOS user id to GitHub login. These logins come before the WorkOS lookup. */
  githubLogins?: ReadonlyMap<string, string>;
  /** Lets the integration find the GitHub account of a person who signs in to Factory with GitHub. */
  workosApiKey?: string;
  /**
   * Tells a card from an automated input. Such a card gets an assignee only
   * when a person moved it or approved a run on it.
   */
  isAutomated?: (workItem: NonNullable<Card['workItem']>) => boolean;
  /** For tests. */
  sessionAddress?: (requestContext: RequestContext | undefined) => SessionAddress | null;
  /** For tests. */
  fetch?: typeof fetch;
}

/** A person who can be the assignee, and why. */
export type Candidate =
  | { userId: string; did: 'moved'; stage: string; at: string }
  | { userId: string; did: 'approved'; at: string }
  | { login: string; did: 'labeled'; label: string; at: string }
  | { userId: string; did: 'started' }
  | { login: string; did: 'opened' };

export type AssignResult =
  | { status: 'assigned'; login: string; candidate: Candidate }
  | { status: 'automated' }
  | { status: 'nobody'; tried: string[] };

/**
 * Assigns each pull request that an agent opens to a person, on every board.
 * An agent opens a pull request with `gh pr create` or the tool
 * source_control_create_change_request. The tools release_publish,
 * hotfix_release and hotfix_release_notes open the release notes pull
 * request themselves. The integration sees all of them after the tool call.
 *
 * The person is the first of these that has a GitHub login:
 * 1. the last person who moved the card on the board or approved a run on it,
 * 2. the person who added the label that brought the card into intake,
 * 3. the person who started the card's session,
 * 4. the author of the issue, when it is a person.
 *
 * Factory does not record who added the label: its intake moves have the
 * actor `factory-rule-dispatcher`. So the integration reads the `labeled`
 * events of the issue on GitHub. Bots never count.
 *
 * A card of an automated input (see isAutomated) gets an assignee only from
 * step 1: when no person touched it, nothing started by a person, and the
 * pull request stays without an assignee.
 */
export class PullRequestAssigneeIntegration implements FactoryIntegration {
  readonly id = 'pull-request-assignee';
  readonly #options: PullRequestAssigneeOptions;
  readonly #sessionAddress: (requestContext: RequestContext | undefined) => SessionAddress | null;
  readonly #githubLogin: (ref: PullRequestRef, userId: string) => Promise<string | null>;

  constructor(options: PullRequestAssigneeOptions) {
    this.#options = options;
    this.#sessionAddress = options.sessionAddress ?? getFactorySessionAddress;
    this.#githubLogin = createGithubLoginLookup({
      githubLogins: options.githubLogins,
      workosApiKey: options.workosApiKey,
      fetch: options.fetch,
      loginForAccountId: (ref, accountId) => options.github.loginForAccountId(ref, accountId),
    });
  }

  routes(): ApiRoute[] {
    return [];
  }

  async postToolObserver({ toolContext, requestContext }: PostToolObserverArgs): Promise<void> {
    const urls = createdPullRequestUrls(toolContext);
    if (urls.length === 0) return;
    const address = this.#sessionAddress(requestContext);
    if (!address) {
      console.warn(`[pull-request-assignee] ${urls.join(', ')}: the session does not work on a Factory card, so the pull request has no assignee.`);
      return;
    }
    for (const url of urls) {
      try {
        const result = await this.assign(address, url);
        console.info(`[pull-request-assignee] ${describe(url, result)}`);
      } catch (error) {
        // The agent opened the pull request. A missing assignee must not stop its work.
        console.warn(`[pull-request-assignee] Could not assign ${url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Assigns one pull request to the person of the card of the session. */
  async assign(address: SessionAddress, url: string): Promise<AssignResult> {
    const ref = refOf(PULL_REQUEST_URL, url);
    if (!ref) throw new Error(`${url} is not a GitHub pull request URL.`);
    const cards = this.#options.cards();
    const binding = await cards.findActiveRunBindingForSession(address);
    const card = binding ? await cards.get({ orgId: address.orgId, id: binding.workItemId }) : null;
    if (!card) throw new Error('the session has no active Factory card.');

    const automated = Boolean(card.workItem && this.#options.isAutomated?.(card.workItem));
    const issue = refOf(ISSUE_URL, card.workItem?.url);
    const candidates = assigneeCandidates({
      card,
      approvals: await approvalsOf(this.#options.audit(), address, card),
      labelEvents: !automated && issue ? await this.#options.github.labelEvents(issue) : [],
      automated,
    });
    if (candidates.length === 0) return automated ? { status: 'automated' } : { status: 'nobody', tried: [] };

    const tried: string[] = [];
    for (const candidate of candidates) {
      const login = 'login' in candidate ? candidate.login : await this.#loginOf(ref, candidate.userId);
      if (!login) {
        tried.push(`${'userId' in candidate ? candidate.userId : '?'} (no GitHub login)`);
        continue;
      }
      const assignees = await this.#options.github.assign(ref, login);
      if (assignees.some(assignee => assignee.toLowerCase() === login.toLowerCase())) return { status: 'assigned', login, candidate };
      tried.push(`@${login} (no access to ${ref.owner}/${ref.repo})`);
    }
    return { status: 'nobody', tried };
  }

  async #loginOf(ref: PullRequestRef, userId: string): Promise<string | null> {
    try {
      return await this.#githubLogin(ref, userId);
    } catch (error) {
      console.warn(`[pull-request-assignee] Could not read the GitHub login of Factory user ${userId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Goes into Factory's startup log, so it must not contain the WorkOS key. */
  diagnostics(): Record<string, unknown> {
    return { configured: true, listedLogins: this.#options.githubLogins?.size ?? 0, workosLookup: Boolean(this.#options.workosApiKey) };
  }
}

/**
 * The people who can be the assignee, in the order of the class comment.
 * The same person comes only once, at their first place.
 */
export function assigneeCandidates(input: { card: Card; approvals: AuditEvent[]; labelEvents: LabelEvent[]; automated: boolean }): Candidate[] {
  const { card, approvals, labelEvents, automated } = input;
  const acted: Array<Extract<Candidate, { did: 'moved' | 'approved' }>> = [];
  for (const entry of card.stageHistory) {
    if (isPerson(entry.by)) acted.push({ userId: entry.by, did: 'moved', stage: entry.stage, at: entry.enteredAt });
  }
  for (const event of approvals) {
    if (event.action !== RUN_APPROVED || !isPerson(event.actorId)) continue;
    if (!event.targets.some(target => target.type === 'work_item' && target.id === card.id)) continue;
    acted.push({ userId: event.actorId, did: 'approved', at: new Date(event.occurredAt).toISOString() });
  }
  acted.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const candidates: Candidate[] = [...acted];
  if (!automated) {
    const labeler = intakeLabeler(card, labelEvents);
    if (labeler) candidates.push(labeler);
    for (const session of Object.values(card.sessions)) {
      if (isPerson(session.startedBy)) candidates.push({ userId: session.startedBy, did: 'started' });
    }
    const author = card.workItem?.author;
    if (author && !isBot(author)) candidates.push({ login: author, did: 'opened' });
  }

  const seen = new Set<string>();
  return candidates.filter(candidate => {
    const key = 'login' in candidate ? `login:${candidate.login.toLowerCase()}` : `user:${candidate.userId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The person who added the label that brought the card into intake: the last
 * person who added a label that the issue still has, up to a few minutes
 * after Factory made the card. When a person added such labels only later,
 * the first of them.
 */
function intakeLabeler(card: Card, events: LabelEvent[]): Extract<Candidate, { did: 'labeled' }> | null {
  const labels = new Set((card.workItem?.labels ?? []).map(label => label.toLowerCase()));
  const byPeople = events.filter(event => event.actorType === 'User' && !isBot(event.actor) && labels.has(event.label.toLowerCase()));
  const limit = card.createdAt.getTime() + INTAKE_DELAY_MS;
  const before = byPeople.filter(event => Date.parse(event.at) <= limit);
  const event = before.at(-1) ?? byPeople[0];
  return event ? { login: event.actor, did: 'labeled', label: event.label, at: event.at } : null;
}

function isBot(login: string): boolean {
  return /\[bot\]$/i.test(login);
}

/** The pull requests that the tool call opened. */
export function createdPullRequestUrls(toolContext: PostToolObserverArgs['toolContext']): string[] {
  if (toolContext.error) return [];
  const created = parseCreatedPullRequest(toolContext);
  if (created) return [created.replace(/\/$/, '')];
  if (!RELEASE_NOTES_TOOLS.has(toolContext.toolName)) return [];
  const output = objectOf(toolContext.output);
  const notes = objectOf(output?.releaseNotes) ?? output;
  if (notes?.status !== 'opened' && notes?.status !== 'updated') return [];
  return typeof notes.url === 'string' && PULL_REQUEST_URL.test(notes.url) ? [notes.url.replace(/\/$/, '')] : [];
}

function objectOf(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return objectOf(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function refOf(pattern: RegExp, url: string | null | undefined): PullRequestRef | null {
  const [, owner, repo, number] = pattern.exec(url ?? '') ?? [];
  return owner && repo && number ? { owner, repo, number: Number(number) } : null;
}

function describe(url: string, result: AssignResult): string {
  switch (result.status) {
    case 'assigned':
      return `Assigned ${url} to @${result.login}, ${why(result.candidate)}.`;
    case 'automated':
      return `${url} has no assignee: an automated input started the card, and no person moved it.`;
    case 'nobody':
      return `${url} has no assignee: no person of the card has a GitHub login with access to the repository${result.tried.length ? ` (tried ${result.tried.join(', ')})` : ''}. An admin can add "<WorkOS user id>=<GitHub login>" to FACTORY_GITHUB_LOGINS.`;
  }
}

function why(candidate: Candidate): string {
  switch (candidate.did) {
    case 'moved':
      return `who moved the card to ${candidate.stage}`;
    case 'approved':
      return 'who approved a run of the card';
    case 'labeled':
      return `who added the label "${candidate.label}"`;
    case 'started':
      return "who started the card's session";
    case 'opened':
      return 'who opened the issue';
  }
}

/** Does the GitHub part of the integration as the Factory GitHub App. */
export function githubAppPullRequestAssignee(app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>): AssigneeGithub {
  // A new installation client each time: an installation token expires after one hour.
  async function client({ owner, repo }: PullRequestRef) {
    const { data } = await app.getAppOctokit().rest.apps.getRepoInstallation({ owner, repo });
    return app.getInstallationOctokit(data.id);
  }
  return {
    async labelEvents(issue) {
      const octokit = await client(issue);
      const events = await octokit.paginate(octokit.rest.issues.listEvents, { owner: issue.owner, repo: issue.repo, issue_number: issue.number, per_page: 100 });
      return events.flatMap(event =>
        event.event === 'labeled' && 'label' in event && event.label?.name && event.actor?.login
          ? [{ label: event.label.name, actor: event.actor.login, actorType: event.actor.type ?? 'User', at: event.created_at }]
          : [],
      );
    },
    async assign(ref, login) {
      const { data } = await (await client(ref)).rest.issues.addAssignees({ owner: ref.owner, repo: ref.repo, issue_number: ref.number, assignees: [login] });
      return (data.assignees ?? []).flatMap(assignee => (assignee?.login ? [assignee.login] : []));
    },
    async loginForAccountId(ref, accountId) {
      const { data } = await (await client(ref)).request('GET /user/{account_id}', { account_id: accountId });
      return data.login ?? null;
    },
  };
}
