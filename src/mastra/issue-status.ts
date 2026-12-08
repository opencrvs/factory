import type { ApiRoute } from '@mastra/core/server';
import { MastraWorker } from '@mastra/core/worker';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory';
import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';

const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\/?$/;
const STATUS_FIELD = 'Status';
const SEARCH_PAGE_SIZE = 50;
const SEARCH_MAX_PAGES = 5;

export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
}

/** The organization project: GitHub calls it a Projects (v2) project. */
export interface ProjectRef {
  owner: string;
  number: number;
}

/** The status that the issue gets at each step of the Factory work. */
export interface IssueStatuses {
  /** The card enters the build phase. */
  building: string;
  /** A pull request of the Factory GitHub App that closes the issue opens, or is ready for review. */
  inReview: string;
  /** That pull request merges. */
  merged: string;
}

/**
 * The parts of a card that the worker reads. The real type is Card in
 * `@mastra/factory`. It is not a public API, so a Factory upgrade can change it.
 */
export interface StatusCard {
  /** For a card from a GitHub issue: integrationId "github", type "issue" and the issue URL. */
  externalSource: { integrationId: string; type: string; url?: string } | null;
  stageHistory: Array<{ stage: string; enteredAt: string }>;
}

/** The kept cards of Factory (KeptCards in `@mastra/factory`). */
export interface StatusCardSource {
  projects(): Promise<ReadonlyArray<{ id: string; orgId: string }>>;
  cards(scope: { orgId: string; factoryProjectId: string }): Promise<readonly StatusCard[]>;
}

export interface FactoryPullRequest {
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  createdAt: string;
  /** The last time that the pull request changed from a draft to ready for review. */
  readyAt: string | null;
  mergedAt: string | null;
  /** The issues that the pull request closes. */
  closes: IssueRef[];
}

/** The Status field of the project, and the item of the issue on the project. */
export interface IssueOnProject {
  projectId: string;
  projectTitle: string;
  fieldId: string;
  /** The status options, in the order of the project. */
  options: Array<{ id: string; name: string }>;
  /** Null when the issue is not on the project. */
  item: { id: string; status: string | null } | null;
}

/** What the worker does on GitHub. githubAppIssueStatus() does it as the Factory GitHub App. */
export interface IssueStatusGithub {
  /** The pull requests of the Factory GitHub App in the organization that changed at or after `since`. */
  factoryPullRequests(since: Date): Promise<FactoryPullRequest[]>;
  /** Null when the project or its Status field does not exist. */
  issueOnProject(issue: IssueRef): Promise<IssueOnProject | null>;
  setStatus(issue: IssueRef, change: { projectId: string; itemId: string; fieldId: string; optionId: string }): Promise<void>;
}

/** One step of the Factory work that sets a status. */
export interface StatusEvent {
  issue: IssueRef;
  status: string;
  /** When the step happened, as an ISO time. */
  at: string;
  /** What happened, for the log. */
  what: string;
}

export interface IssueStatusOptions {
  github: IssueStatusGithub;
  statuses: IssueStatuses;
  /** The stage id of the build phase on the board, for example "execute". */
  buildStage: string;
  /** How often the worker looks for new steps. */
  intervalMs?: number;
  /**
   * How far back the worker looks again each time. GitHub search shows a
   * change some time after it happens, so the worker looks at a step more
   * than one time. It acts on each step only once.
   */
  overlapMs?: number;
  /** For tests. */
  now?: () => Date;
}

const DEFAULT_INTERVAL_MS = 2 * 60_000;
const DEFAULT_OVERLAP_MS = 15 * 60_000;

/**
 * Moves the GitHub issue of Factory work forward on a project of the GitHub
 * organization:
 * - to `building` when the card of the issue enters the build phase,
 * - to `inReview` when a pull request of the Factory GitHub App that closes
 *   the issue opens or is ready for review,
 * - to `merged` when that pull request merges.
 *
 * A worker looks for these steps every few minutes. It acts only on steps
 * that happened since its last look, so a status that a person moved back,
 * for example after QA, stays there. It also moves an issue only forward: an
 * issue that is already at a later status does not change. Pull requests
 * that people open do not change the status.
 */
export class IssueStatusIntegration implements FactoryIntegration {
  readonly id = 'issue-status';
  readonly #options: IssueStatusOptions;

  constructor(options: IssueStatusOptions) {
    this.#options = options;
  }

  routes(): ApiRoute[] {
    return [];
  }

  workers(ctx: IntegrationContext): MastraWorker[] {
    const cards = ctx.runtime?.keptCards;
    if (!cards) {
      console.warn('[issue-status] Factory gives no cards to workers, so the issue status does not change.');
      return [];
    }
    const options = this.#options;
    const seen = new SeenEvents();
    return [
      new IssueStatusWorker(window => sweepIssueStatus({ ...options, cards, seen }, window), {
        intervalMs: options.intervalMs ?? DEFAULT_INTERVAL_MS,
        overlapMs: options.overlapMs ?? DEFAULT_OVERLAP_MS,
        now: options.now ?? (() => new Date()),
      }),
    ];
  }

  diagnostics(): Record<string, unknown> {
    return { configured: true, buildStage: this.#options.buildStage, statuses: this.#options.statuses };
  }
}

/** Runs a sweep for each time window, one after the other. Factory runs one replica, so it needs no lease. */
export class IssueStatusWorker extends MastraWorker {
  readonly name = 'issue-status';
  readonly #sweep: (window: { from: Date; to: Date }) => Promise<unknown>;
  readonly #intervalMs: number;
  readonly #overlapMs: number;
  readonly #now: () => Date;
  #lastTo: Date | undefined;
  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(
    sweep: (window: { from: Date; to: Date }) => Promise<unknown>,
    options: { intervalMs: number; overlapMs: number; now: () => Date },
  ) {
    super();
    this.#sweep = sweep;
    this.#intervalMs = options.intervalMs;
    this.#overlapMs = options.overlapMs;
    this.#now = options.now;
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    // After a restart, the first sweep looks back one overlap.
    this.#lastTo = this.#now();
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
    const to = this.#now();
    const from = new Date((this.#lastTo ?? to).getTime() - this.#overlapMs);
    try {
      await this.#sweep({ from, to });
      this.#lastTo = to;
    } catch (error) {
      // The next sweep looks at this window again.
      console.warn(`[issue-status] The sweep failed: ${error instanceof Error ? error.message : String(error)}`);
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

/** The steps that the worker already acted on, so that it acts on each step once. */
export class SeenEvents {
  readonly #keys = new Map<string, number>();

  has(event: StatusEvent): boolean {
    return this.#keys.has(SeenEvents.#key(event));
  }

  add(event: StatusEvent): void {
    this.#keys.set(SeenEvents.#key(event), Date.parse(event.at));
  }

  /** Forgets the steps before `from`. A sweep does not look at them again. */
  forgetBefore(from: Date): void {
    for (const [key, at] of this.#keys) if (at < from.getTime()) this.#keys.delete(key);
  }

  static #key(event: StatusEvent): string {
    return `${issueName(event.issue)}|${event.status}|${event.at}`;
  }
}

/**
 * The steps in the window [from, to), oldest first. An issue can have more
 * than one step in a window, for example the build and the pull request.
 */
export function statusEvents(input: {
  cards: readonly StatusCard[];
  pullRequests: readonly FactoryPullRequest[];
  from: Date;
  to: Date;
  buildStage: string;
  statuses: IssueStatuses;
}): StatusEvent[] {
  const inWindow = (at: string | null): at is string => {
    const time = at ? Date.parse(at) : NaN;
    return time >= input.from.getTime() && time < input.to.getTime();
  };
  const events: StatusEvent[] = [];
  for (const card of input.cards) {
    const issue = issueOf(card);
    if (!issue) continue;
    for (const entry of card.stageHistory) {
      if (entry.stage === input.buildStage && inWindow(entry.enteredAt)) {
        events.push({ issue, status: input.statuses.building, at: entry.enteredAt, what: `its card entered the ${input.buildStage} phase` });
      }
    }
  }
  for (const pullRequest of input.pullRequests) {
    const step =
      pullRequest.state === 'MERGED' && inWindow(pullRequest.mergedAt)
        ? { status: input.statuses.merged, at: pullRequest.mergedAt, what: `${pullRequest.url} merged` }
        : pullRequest.state === 'OPEN' && !pullRequest.isDraft
          ? [pullRequest.readyAt, pullRequest.createdAt]
              .filter(inWindow)
              .map(at => ({ status: input.statuses.inReview, at, what: `${pullRequest.url} is ready for review` }))[0]
          : undefined;
    if (!step) continue;
    for (const issue of pullRequest.closes) events.push({ issue, ...step });
  }
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Looks for the steps in the window and sets the status of each issue. Returns the changes, for tests. */
export async function sweepIssueStatus(
  deps: { cards: StatusCardSource; github: IssueStatusGithub; statuses: IssueStatuses; buildStage: string; seen: SeenEvents },
  window: { from: Date; to: Date },
): Promise<string[]> {
  const cards: StatusCard[] = [];
  for (const project of await deps.cards.projects()) {
    cards.push(...(await deps.cards.cards({ orgId: project.orgId, factoryProjectId: project.id })));
  }
  const pullRequests = await deps.github.factoryPullRequests(window.from);
  const events = statusEvents({ cards, pullRequests, ...window, buildStage: deps.buildStage, statuses: deps.statuses });

  const changes: string[] = [];
  for (const event of events) {
    if (deps.seen.has(event)) continue;
    try {
      const change = await setStatus(deps.github, event);
      if (change) {
        changes.push(change);
        console.info(`[issue-status] ${change}, because ${event.what}.`);
      }
      deps.seen.add(event);
    } catch (error) {
      // The step is not marked as seen, so the next sweep tries it again.
      console.warn(`[issue-status] Could not set ${issueName(event.issue)} to "${event.status}": ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  deps.seen.forgetBefore(window.from);
  return changes;
}

/** Sets the status when the issue moves forward. Returns what changed, or null. */
async function setStatus(github: IssueStatusGithub, event: StatusEvent): Promise<string | null> {
  const name = issueName(event.issue);
  const found = await github.issueOnProject(event.issue);
  const option = found?.options.find(({ name: optionName }) => optionName === event.status);
  if (!found || !option) {
    console.warn(`[issue-status] The project has no "${event.status}" option in its ${STATUS_FIELD} field.`);
    return null;
  }
  if (!found.item) return null;
  const options = found.options.map(({ name: optionName }) => optionName);
  if (reasonToKeep(options, found.item.status, event.status)) return null;
  await github.setStatus(event.issue, { projectId: found.projectId, itemId: found.item.id, fieldId: found.fieldId, optionId: option.id });
  return `Moved ${name} from "${found.item.status ?? 'no status'}" to "${event.status}"`;
}

function issueOf(card: StatusCard): IssueRef | null {
  const source = card.externalSource;
  if (source?.integrationId !== 'github' || source.type !== 'issue' || !source.url) return null;
  const [, owner, repo, number] = ISSUE_URL.exec(source.url) ?? [];
  return owner && repo && number ? { owner, repo, number: Number(number) } : null;
}

function issueName(issue: IssueRef): string {
  return `${issue.owner}/${issue.repo}#${issue.number}`;
}

/**
 * The reason not to change the status, or null when the issue must move. The
 * issue moves only when the new status comes after the current status in the
 * options of the project. An issue with no status, or with a status that is
 * not an option, moves.
 */
export function reasonToKeep(options: string[], current: string | null, target: string): string | null {
  if (current === target) return `is already "${target}"`;
  const currentIndex = current ? options.indexOf(current) : -1;
  if (currentIndex > options.indexOf(target)) return `is at "${current}", which comes after "${target}"`;
  return null;
}

/**
 * Reads FACTORY_ISSUE_PROJECT: the organization and the number of the
 * project, such as `opencrvs/4`. Undefined when it is not set.
 */
export function parseProjectRef(raw: string | undefined): ProjectRef | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const match = /^([A-Za-z0-9-]+)\/(\d+)$/.exec(value);
  if (!match?.[1] || !match[2]) {
    throw new Error(`FACTORY_ISSUE_PROJECT has an incorrect value "${value}". Use <organization>/<project number>, for example opencrvs/4.`);
  }
  return { owner: match[1], number: Number(match[2]) };
}

const PULL_REQUESTS_QUERY = `
  query ($q: String!, $cursor: String) {
    search(query: $q, type: ISSUE, first: ${SEARCH_PAGE_SIZE}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ... on PullRequest {
          url
          state
          isDraft
          createdAt
          mergedAt
          timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], last: 1) {
            nodes { ... on ReadyForReviewEvent { createdAt } }
          }
          closingIssuesReferences(first: 10) {
            nodes { number repository { name owner { login } } }
          }
        }
      }
    }
  }`;

const ISSUE_ON_PROJECT_QUERY = `
  query ($projectOwner: String!, $projectNumber: Int!, $owner: String!, $repo: String!, $number: Int!) {
    organization(login: $projectOwner) {
      projectV2(number: $projectNumber) {
        id
        title
        field(name: "${STATUS_FIELD}") {
          ... on ProjectV2SingleSelectField { id options { id name } }
        }
      }
    }
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        projectItems(first: 20) {
          nodes {
            id
            project { id }
            status: fieldValueByName(name: "${STATUS_FIELD}") {
              ... on ProjectV2ItemFieldSingleSelectValue { name }
            }
          }
        }
      }
    }
  }`;

const SET_STATUS_MUTATION = `
  mutation ($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(
      input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId } }
    ) {
      projectV2Item { id }
    }
  }`;

interface PullRequestsData {
  search: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<{
      url?: string;
      state?: 'OPEN' | 'CLOSED' | 'MERGED';
      isDraft?: boolean;
      createdAt?: string;
      mergedAt?: string | null;
      timelineItems?: { nodes: Array<{ createdAt?: string }> };
      closingIssuesReferences?: { nodes: Array<{ number: number; repository: { name: string; owner: { login: string } } }> };
    }>;
  };
}

interface IssueOnProjectData {
  organization: {
    projectV2: {
      id: string;
      title: string;
      field: { id: string; options: Array<{ id: string; name: string }> } | Record<string, never> | null;
    } | null;
  } | null;
  repository: {
    issue: {
      projectItems: { nodes: Array<{ id: string; project: { id: string }; status: { name: string } | Record<string, never> | null }> };
    } | null;
  } | null;
}

/**
 * Does the GitHub part of the worker as the Factory GitHub App. The app needs
 * read and write access to the projects of the organization. `appSlug` names
 * the app, so that the worker finds only the pull requests that Factory opened.
 */
export function githubAppIssueStatus(
  app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>,
  project: ProjectRef,
  appSlug: string,
): IssueStatusGithub {
  // A new installation client each time: an installation token expires after one hour.
  async function client() {
    const { data } = await app.getAppOctokit().rest.apps.getOrgInstallation({ org: project.owner });
    return app.getInstallationOctokit(data.id);
  }
  return {
    async factoryPullRequests(since) {
      const octokit = await client();
      // GitHub search takes a time to the second.
      const q = `is:pr author:app/${appSlug} org:${project.owner} updated:>=${since.toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
      const pullRequests: FactoryPullRequest[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < SEARCH_MAX_PAGES; page++) {
        const data: PullRequestsData = await octokit.graphql<PullRequestsData>(PULL_REQUESTS_QUERY, { q, cursor });
        for (const node of data.search.nodes) {
          if (!node.url || !node.state || !node.createdAt) continue;
          pullRequests.push({
            url: node.url,
            state: node.state,
            isDraft: node.isDraft ?? false,
            createdAt: node.createdAt,
            readyAt: node.timelineItems?.nodes[0]?.createdAt ?? null,
            mergedAt: node.mergedAt ?? null,
            closes: (node.closingIssuesReferences?.nodes ?? []).map(issue => ({
              owner: issue.repository.owner.login,
              repo: issue.repository.name,
              number: issue.number,
            })),
          });
        }
        if (!data.search.pageInfo.hasNextPage) break;
        cursor = data.search.pageInfo.endCursor;
      }
      return pullRequests;
    },
    async issueOnProject(issue) {
      const data = await (await client()).graphql<IssueOnProjectData>(ISSUE_ON_PROJECT_QUERY, {
        projectOwner: project.owner,
        projectNumber: project.number,
        owner: issue.owner,
        repo: issue.repo,
        number: issue.number,
      });
      const board = data.organization?.projectV2;
      const field = board?.field;
      if (!board || !field || !('options' in field)) return null;
      const item = data.repository?.issue?.projectItems.nodes.find(node => node.project.id === board.id);
      return {
        projectId: board.id,
        projectTitle: board.title,
        fieldId: field.id,
        options: field.options,
        item: item ? { id: item.id, status: item.status && 'name' in item.status ? item.status.name : null } : null,
      };
    },
    async setStatus(_issue, change) {
      await (await client()).graphql(SET_STATUS_MUTATION, change);
    },
  };
}
