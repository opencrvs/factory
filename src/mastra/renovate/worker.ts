import type { ApiRoute } from '@mastra/core/server';
import type { MastraWorker } from '@mastra/core/worker';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory';

import { isPerson } from '../approver-review.ts';
import type { SweepCard, SweepStorage } from '../hotfix/sweep.ts';
import { IssueStatusWorker } from '../issue-status.ts';
import type { RenovateConfig } from './config.ts';
import { decide, runIdOf, WORKER_PHASES, type RenovateAction, type Situation } from './decide.ts';
import type { RenovateGithubWrites } from './github-writes.ts';
import type { RenovateGithub } from './github.ts';
import { closeComment, mergeRequestMessage, urgentMessage } from './messages.ts';
import type { PrescreenStore } from './store.ts';
import { errorText } from './text.ts';
import { pullRequestNumber } from './tools.ts';

const NAME = 'renovate-worker';
const DEFAULT_INTERVAL_MS = 5 * 60_000;
const PHASES_WITH_WORK: readonly string[] = [WORKER_PHASES.intake, WORKER_PHASES.mergeNow, WORKER_PHASES.close];
/** GitHub answers these when it does not let the app run the jobs again, for example without Actions: write. */
const RERUN_REFUSED: readonly unknown[] = [403, 404, 422];

/** The parts of a Factory card that the worker reads. The real type is not a public API, so an upgrade can change it. */
export interface RenovateCard extends SweepCard {
  stageHistory: ReadonlyArray<{ stage: string; by: string }>;
}

export interface RenovateCardSource {
  projects(): Promise<ReadonlyArray<{ id: string; orgId: string }>>;
  cards(scope: { orgId: string; factoryProjectId: string }): Promise<readonly RenovateCard[]>;
}

export interface RenovateWorkerOptions {
  config: RenovateConfig;
  github: RenovateGithub;
  writes: RenovateGithubWrites;
  /** Posts a message in the Slack channel of the team. Null when Slack is off. */
  postInSlack: ((text: string) => Promise<unknown>) | null;
  store: Pick<PrescreenStore, 'find' | 'markMergeAsked'>;
  boardKey: string;
  /** The label that sends a card from Intake to Prescreen. An intake route reads it. */
  startLabel: string;
  /** Only log what the worker would do. */
  dryRun: boolean;
  intervalMs?: number;
  /** For tests. */
  now?: () => number;
}

/** The action in words, for the log. */
export function describeAction(action: RenovateAction, startLabel: string): string {
  switch (action.type) {
    case 'wait':
      return `wait. ${action.reason}`;
    case 'start-prescreen':
      return `add the label ${startLabel}`;
    case 'resend-start-label':
      return `remove the label ${startLabel} and add it again, because the card still waits in Intake`;
    case 'ask-to-merge':
      return `ask in Slack to ${action.approved ? 'merge' : 'approve and merge'} it`;
    case 'close':
      return 'close the pull request';
    case 'rerun-failed-jobs':
      return `run the failed jobs again of the runs ${action.runIds.join(', ')}`;
    case 'move':
      return `move the card to ${action.to}${action.urgent ? ' and post in Slack' : ''}. ${action.reason}`;
  }
}

async function readSituation(options: RenovateWorkerOptions, card: RenovateCard, number: number, labelWait: (hasLabel: boolean) => number): Promise<Situation> {
  const { config, github, store } = options;
  const pullRequest = await github.pullRequest(number);
  const [allChecks, merge, prescreen] = await Promise.all([github.checks(pullRequest.headSha), github.mergeState(number), store.find(number)]);
  const checks = allChecks.filter(check => !config.ignoredWorkflows.includes(check.workflow ?? ''));
  const failedRuns = [...new Set(checks.filter(check => check.failed).map(runIdOf))].filter(id => id !== null);
  return {
    phase: card.stages[0] ?? '',
    movedByPerson: isPerson(card.stageHistory.at(-1)?.by),
    hasLeftIntake: card.stageHistory.some(entry => entry.stage !== WORKER_PHASES.intake),
    labelWaitMs: labelWait(card.stages[0] === WORKER_PHASES.intake && pullRequest.labels.includes(options.startLabel)),
    pullRequest,
    checks,
    attempts: new Map(await Promise.all(failedRuns.map(async id => [id, await github.runAttempt(id)] as const))),
    merge,
    prescreen,
  };
}

type SweepDeps = RenovateWorkerOptions & { cards: RenovateCardSource; storage: SweepStorage };

/** Queues the move as a decision, as hotfix/sweep.ts does, so that the board checks of Factory apply. Returns false when the move is queued already or the card changed. */
async function moveCard(deps: SweepDeps, card: SweepCard, to: string, text: string): Promise<boolean> {
  const identity = `${NAME}:${card.id}:${card.revision}:${to}`;
  const { status } = await deps.storage.commitRuleEvaluation({
    orgId: card.orgId,
    factoryProjectId: card.factoryProjectId,
    workItemId: card.id,
    ingress: { identity },
    expectedRevision: card.revision,
    actor: { type: 'system', id: NAME },
    outcome: { status: 'accepted' },
    decisions: [{ type: 'transition', idempotencyKey: identity, board: deps.boardKey, stage: to, message: { text } }],
    causalChain: [],
    now: new Date(),
  });
  return status === 'committed';
}

/** Does the action. The state on GitHub, on the board or in the store then changes, so the next look does not do it again. */
async function act(deps: SweepDeps, action: RenovateAction, card: SweepCard, situation: Situation): Promise<void> {
  const { writes, postInSlack, startLabel } = deps;
  const { pullRequest, prescreen } = situation;
  const { number } = pullRequest;
  switch (action.type) {
    case 'wait':
      return;
    case 'start-prescreen':
      return writes.addLabel(number, startLabel);
    case 'resend-start-label':
      await writes.removeLabel(number, startLabel);
      return writes.addLabel(number, startLabel);
    case 'rerun-failed-jobs':
      try {
        for (const runId of action.runIds) await writes.rerunFailedJobs(runId);
      } catch (error) {
        if (!RERUN_REFUSED.includes((error as { status?: number }).status)) throw error;
        console.warn(`[${NAME}] GitHub refused to run the failed jobs of #${number} again: ${errorText(error)}`);
        await act(deps, { type: 'move', to: 'needs-person', reason: 'CI is red, and GitHub did not let the factory run the failed jobs again.', urgent: true }, card, situation);
      }
      return;
    case 'ask-to-merge':
      if (!postInSlack) throw new Error('Slack is off, so the factory cannot ask a person to merge.');
      await postInSlack(mergeRequestMessage(pullRequest, action.approved));
      return deps.store.markMergeAsked(number, pullRequest.headSha);
    case 'close':
      await writes.close(number);
      // The pull request is closed now, so the next look does not try the comment again.
      return writes.comment(number, closeComment(prescreen!));
    case 'move':
      if (!(await moveCard(deps, card, action.to, action.reason)) || !action.urgent) return;
      if (!postInSlack) throw new Error('Slack is off, so the factory cannot tell a person about the card.');
      await postInSlack(urgentMessage(pullRequest, action.reason));
      return;
  }
}

/**
 * One look at the cards of the Renovate board. It decides what to do for each
 * card (decide.ts), and does it. In dry run it only logs it. It logs a decision
 * again only after it changed. Returns the new lines.
 */
export function createRenovateSweep(options: SweepDeps): () => Promise<string[]> {
  const now = options.now ?? Date.now;
  let logged = new Map<string, string>();
  /** When the worker first saw each card that has the start label but waits in Intake. A restart starts the wait again. */
  const waitingSince = new Map<string, number>();
  const labelWait = (cardId: string, hasLabel: boolean): number => {
    if (!hasLabel) {
      waitingSince.delete(cardId);
      return 0;
    }
    const since = waitingSince.get(cardId) ?? now();
    waitingSince.set(cardId, since);
    return now() - since;
  };
  return async () => {
    const lines: string[] = [];
    const seen = new Map<string, string>();
    const inIntake = new Set<string>();
    for (const project of await options.cards.projects()) {
      for (const kept of await options.cards.cards({ orgId: project.orgId, factoryProjectId: project.id })) {
        const phase = kept.stages[0] ?? '';
        if (kept.board !== options.boardKey || !PHASES_WITH_WORK.includes(phase)) continue;
        const number = kept.externalSource?.type === 'pull-request' ? pullRequestNumber(kept.externalSource.url, options.config) : null;
        if (number === null) continue;
        if (phase === WORKER_PHASES.intake) inIntake.add(kept.id);
        try {
          const situation = await readSituation(options, kept, number, hasLabel => labelWait(kept.id, hasLabel));
          const action = decide(situation, options.config, options.startLabel);
          const line = `#${number}: ${describeAction(action, options.startLabel)}`;
          seen.set(kept.id, line);
          if (logged.get(kept.id) !== line) {
            lines.push(line);
            console.info(`[${NAME}] ${options.dryRun ? 'DRY RUN ' : ''}${line}`);
          }
          if (options.dryRun || action.type === 'wait') continue;
          // The kept cards can be old. Read the card before the write, and act only when it is still in the phase.
          const card = await options.storage.get({ orgId: kept.orgId, id: kept.id });
          if (!card || card.board !== options.boardKey || card.stages[0] !== phase) continue;
          await act(options, action, card, situation);
          if (action.type === 'resend-start-label') waitingSince.set(kept.id, now());
        } catch (error) {
          // The next look tries this card again. One broken card does not stop the others.
          console.warn(`[${NAME}] Could not finish the work on #${number}: ${errorText(error)}`);
        }
      }
    }
    for (const id of waitingSince.keys()) if (!inIntake.has(id)) waitingSince.delete(id);
    logged = seen;
    return lines;
  };
}

/** Looks at the cards of the Renovate board every few minutes. */
export class RenovateWorkerIntegration implements FactoryIntegration {
  readonly id = NAME;
  readonly #options: RenovateWorkerOptions;

  constructor(options: RenovateWorkerOptions) {
    this.#options = options;
  }

  routes(): ApiRoute[] {
    return [];
  }

  workers(ctx: IntegrationContext): MastraWorker[] {
    const cards = ctx.runtime?.keptCards;
    const storage = ctx.runtime?.workItems;
    if (!cards || !storage) {
      console.warn(`[${NAME}] Factory gives no cards to workers, so nothing looks at the Renovate cards.`);
      return [];
    }
    const sweep = createRenovateSweep({ ...this.#options, cards, storage });
    return [new IssueStatusWorker(sweep, { name: NAME, intervalMs: this.#options.intervalMs ?? DEFAULT_INTERVAL_MS, overlapMs: 0, now: () => new Date() })];
  }

  diagnostics(): Record<string, unknown> {
    return { configured: true, dryRun: this.#options.dryRun, slack: this.#options.postInSlack !== null, boardKey: this.#options.boardKey };
  }
}
