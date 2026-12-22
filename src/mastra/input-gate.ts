import type { ApiRoute } from '@mastra/core/server';
import { MastraWorker } from '@mastra/core/worker';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory';
import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';

import type { IssueRef } from './issue-status.ts';
import { isTrivyIssue, TRIVY_SOURCE } from './trivy/issues.ts';

const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\/?$/;
const DEFAULT_INTERVAL_MS = 5 * 60_000;
/** A label that the gate added shows on the card only after the webhook. Until then, the card counts as started. */
const RECENT_START_MS = 30 * 60_000;
/**
 * A card that has the start label and still waits in Intake after this time
 * did not get its label event, for example because the server restarted when
 * GitHub sent it. The gate then removes the label and adds it again, so that
 * GitHub sends the event again and the intake route moves the card.
 */
const RESEND_AFTER_MS = 10 * 60_000;

/** The phases where a card of a source takes a place. A card with an open pull request also takes one, in any phase. */
export const ACTIVE_PHASES = ['triage', 'root-cause', 'planning', 'execute', 'pr-review'];

/** The parts of a card that the gate reads. inputGateCard() reads them from a Factory card. */
export interface GateCard {
  /** The id of the card. Each project has its own card for an issue. */
  id?: string;
  board: string | null;
  /** The phase that the card is in. */
  phase: string | undefined;
  /** Every phase that the card was in. */
  phaseHistory: string[];
  labels: string[];
  author: string | null;
  /** `open` or `closed` for a GitHub issue. */
  state: string | null;
  /** The card has an open pull request. */
  hasOpenPullRequest: boolean;
  issue: IssueRef | null;
  createdAt: Date;
  /** The input that filed the issue, from the findings table. Null when the table has no row for it. */
  source?: string | null;
}

export interface GateOptions {
  /** The board of the cards of the automated inputs. */
  boardKey: string;
  /** The issue author of the Factory GitHub App, for example `opencrvs-factory[bot]`. */
  appLogin: string;
  /** The label that sends a waiting card to Triage. An intake route reads it. */
  startLabel: string;
  /** The most active cards of one source at the same time. */
  maxActive: number;
  /** The inputs that are off, by name (`flaky-e2e`), or `all`. Their cards stay in Intake. */
  off: ReadonlySet<string>;
}

export interface GateStart {
  source: string;
  issue: IssueRef;
}

/**
 * The cards that the gate starts now: for each source that is on, the oldest
 * cards that wait in Intake, until the source has `maxActive` active cards. A
 * card is active in the active phases, and in any phase while it has an open
 * pull request, Needs a person too, so that the team gets at most
 * `maxActive` open pull requests of each source. A card counts when the
 * Factory app or the Trivy scan filed its issue, the issue is open, and it is
 * on `boardKey`.
 *
 * A card in Intake that has the start label and was never in another phase
 * counts as active: the intake route did not move it yet. A card that came
 * back to Intake from a later phase waits for a person and does not count.
 */
export function cardsToStart(cards: readonly GateCard[], options: GateOptions, recentlyStarted: ReadonlySet<string> = new Set()): GateStart[] {
  if (options.off.has('all')) return [];
  const starts: GateStart[] = [];
  const ours = cards.filter(card => card.board === options.boardKey && card.issue && card.state === 'open' && isAutomatedCard(card, options.appLogin) && card.source);
  for (const source of [...new Set(ours.map(card => card.source!))].sort()) {
    if (options.off.has(source)) continue;
    const mine = ours.filter(card => card.source === source);
    const waitsForRoute = (card: GateCard) =>
      card.phase === 'intake' &&
      (card.labels.includes(options.startLabel) || recentlyStarted.has(issueName(card.issue!))) &&
      card.phaseHistory.every(phase => phase === 'intake');
    const active = mine.filter(card => ACTIVE_PHASES.includes(card.phase ?? '') || card.hasOpenPullRequest || waitsForRoute(card)).length;
    const waiting = mine
      .filter(
        card =>
          card.phase === 'intake' &&
          !card.labels.includes(options.startLabel) &&
          !recentlyStarted.has(issueName(card.issue!)) &&
          card.phaseHistory.every(phase => phase === 'intake'),
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (const card of waiting.slice(0, Math.max(0, options.maxActive - active))) starts.push({ source, issue: card.issue! });
  }
  return starts;
}

/** Reads a Factory card. The Card type of `@mastra/factory` is not a public API, so an upgrade can change it. The sweep adds the source. */
export function inputGateCard(card: {
  id?: string;
  board: string | null;
  stages: readonly string[];
  stageHistory: ReadonlyArray<{ stage: string }>;
  workItem: {
    labels: string[];
    author: string | null;
    state: string | null;
    url: string | null;
    createdAt: Date | string;
    /** The issue and each pull request that is attached to the card. */
    sources?: ReadonlyArray<{ sourceType: string; state: string | null }>;
  };
}): GateCard {
  const [, owner, repo, number] = ISSUE_URL.exec(card.workItem.url ?? '') ?? [];
  return {
    ...(card.id ? { id: card.id } : {}),
    board: card.board,
    phase: card.stages[0],
    phaseHistory: card.stageHistory.map(entry => entry.stage),
    labels: card.workItem.labels,
    author: card.workItem.author,
    state: card.workItem.state,
    hasOpenPullRequest: (card.workItem.sources ?? []).some(source => /pull.?request/i.test(source.sourceType) && source.state === 'open'),
    issue: owner && repo && number ? { owner, repo, number: Number(number) } : null,
    createdAt: new Date(card.workItem.createdAt),
  };
}

/** What the gate does on GitHub. githubAppLabels() does it as the Factory GitHub App. */
export interface GateGithub {
  addLabel(issue: IssueRef, label: string): Promise<void>;
  /** Does nothing when the issue does not have the label. */
  removeLabel(issue: IssueRef, label: string): Promise<void>;
}

/** The cards of every project. Factory gives them to workers as `runtime.keptCards`. */
export interface GateCardSource {
  projects(): Promise<ReadonlyArray<{ id: string; orgId: string }>>;
  cards(scope: { orgId: string; factoryProjectId: string }): Promise<ReadonlyArray<Parameters<typeof inputGateCard>[0]>>;
}

export interface InputGateOptions extends GateOptions {
  github: GateGithub;
  /** The input that filed each issue, by `owner/repo#number`, from the findings table. */
  sources: (issues: readonly IssueRef[]) => Promise<ReadonlyMap<string, string>>;
  intervalMs?: number;
  /** For tests. */
  now?: () => number;
}

/**
 * Holds the cards of the automated inputs in Intake, so that each input has
 * at most `maxActive` cards in Triage, Root cause, Planning, Building and
 * Review. A worker looks every few minutes. When an input has room, it adds
 * the start label to its oldest waiting card. The intake route "The input
 * gate starts a finding" then moves the card to Triage, which starts on its
 * own for automated cards.
 */
export class InputGateIntegration implements FactoryIntegration {
  readonly id = 'input-gate';
  readonly #options: InputGateOptions;

  constructor(options: InputGateOptions) {
    this.#options = options;
  }

  routes(): ApiRoute[] {
    return [];
  }

  workers(ctx: IntegrationContext): MastraWorker[] {
    const cards = ctx.runtime?.keptCards;
    if (!cards) {
      console.warn('[input-gate] Factory gives no cards to workers, so automated cards stay in Intake.');
      return [];
    }
    const options = this.#options;
    const sweep = createGateSweep({ ...options, cards: cards as unknown as GateCardSource });
    return [new InputGateWorker(sweep, options.intervalMs ?? DEFAULT_INTERVAL_MS)];
  }

  diagnostics(): Record<string, unknown> {
    const { boardKey, appLogin, startLabel, maxActive, off } = this.#options;
    return { configured: true, boardKey, appLogin, startLabel, maxActive, off: [...off] };
  }
}

/** One look at the cards. Returns the issues that it started, for tests and the log. */
export function createGateSweep(options: InputGateOptions & { cards: GateCardSource }): () => Promise<string[]> {
  const now = options.now ?? Date.now;
  const recent = new Map<string, number>();
  /** When the gate first saw each card that has the start label but waits in Intake. */
  const waitingSince = new Map<string, number>();
  return async () => {
    for (const [name, at] of recent) if (at < now() - RECENT_START_MS) recent.delete(name);
    // Another project, even in another organization, can sync the same
    // repository and have its own card for the same issue, on another board.
    // So keep every card, once by its id, and let the board decide. Never keep
    // one card for each issue: that can drop the card on our board.
    const byId = new Map<string, GateCard>();
    for (const project of await options.cards.projects()) {
      for (const raw of await options.cards.cards({ orgId: project.orgId, factoryProjectId: project.id })) {
        const card = inputGateCard(raw);
        if (!card.issue) continue;
        byId.set(card.id ?? `${project.id}|${issueName(card.issue)}`, card);
      }
    }
    const ours = [...byId.values()].filter(card => card.board === options.boardKey && isAutomatedCard(card, options.appLogin));
    const sources = await options.sources(ours.map(card => card.issue!));
    const cards = ours.map(card => ({ ...card, source: isTrivyCard(card) ? TRIVY_SOURCE : (sources.get(issueName(card.issue!)) ?? null) }));
    const started: string[] = [];

    const stuck = cards.filter(
      card =>
        card.source &&
        !options.off.has('all') &&
        !options.off.has(card.source) &&
        card.state === 'open' &&
        card.phase === 'intake' &&
        card.labels.includes(options.startLabel) &&
        card.phaseHistory.every(phase => phase === 'intake'),
    );
    const stuckNames = new Set(stuck.map(card => issueName(card.issue!)));
    for (const name of waitingSince.keys()) if (!stuckNames.has(name)) waitingSince.delete(name);
    for (const card of stuck) {
      const name = issueName(card.issue!);
      const since = waitingSince.get(name) ?? now();
      waitingSince.set(name, since);
      if (now() - since < RESEND_AFTER_MS) continue;
      try {
        await options.github.removeLabel(card.issue!, options.startLabel);
        await options.github.addLabel(card.issue!, options.startLabel);
        waitingSince.set(name, now());
        started.push(name);
        console.info(`[input-gate] ${name} still waits in Intake with ${options.startLabel}, so the gate added the label again to send the event again.`);
      } catch (error) {
        console.warn(`[input-gate] Could not add ${options.startLabel} again to ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const { source, issue } of cardsToStart(cards, options, new Set(recent.keys()))) {
      const name = issueName(issue);
      try {
        await options.github.addLabel(issue, options.startLabel);
        recent.set(name, now());
        started.push(name);
        console.info(`[input-gate] Added ${options.startLabel} to ${name}, so that its ${source} card goes to Triage.`);
      } catch (error) {
        console.warn(`[input-gate] Could not add ${options.startLabel} to ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return started;
  };
}

/** Runs the sweep every `intervalMs`. Factory runs one replica, so it needs no lease. */
export class InputGateWorker extends MastraWorker {
  readonly name = 'input-gate';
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
      console.warn(`[input-gate] The sweep failed: ${error instanceof Error ? error.message : String(error)}`);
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
 * Reads FACTORY_INPUTS_OFF: the names of the inputs that are off, such as
 * `flaky-e2e`, separated by commas, or `all`.
 */
export function parseInputsOff(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map(name => name.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Adds labels as the Factory GitHub App. The app needs write access to the issues of the repository. */
export function githubAppLabels(app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>): GateGithub {
  return {
    async addLabel(issue, label) {
      const { data } = await app.getAppOctokit().rest.apps.getOrgInstallation({ org: issue.owner });
      const octokit = await app.getInstallationOctokit(data.id);
      await octokit.rest.issues.addLabels({ owner: issue.owner, repo: issue.repo, issue_number: issue.number, labels: [label] });
    },
    async removeLabel(issue, label) {
      const { data } = await app.getAppOctokit().rest.apps.getOrgInstallation({ org: issue.owner });
      const octokit = await app.getInstallationOctokit(data.id);
      try {
        await octokit.rest.issues.removeLabel({ owner: issue.owner, repo: issue.repo, issue_number: issue.number, name: label });
      } catch (error) {
        // 404: the issue does not have the label.
        if ((error as { status?: number }).status !== 404) throw error;
      }
    },
  };
}

function isTrivyCard(card: GateCard): boolean {
  return card.issue !== null && isTrivyIssue({ url: `https://github.com/${card.issue.owner}/${card.issue.repo}/issues/${card.issue.number}`, labels: card.labels });
}

function isAutomatedCard(card: GateCard, appLogin: string): boolean {
  return card.author === appLogin || isTrivyCard(card);
}

function issueName(issue: IssueRef): string {
  return `${issue.owner}/${issue.repo}#${issue.number}`;
}
