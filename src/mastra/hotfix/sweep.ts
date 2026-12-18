/**
 * A backstop for the hotfix rules (rules.ts). The rules move a card when
 * GitHub sends the merge or the close of one of its pull requests, but only
 * when Factory links that pull request to the card. Some pull requests have
 * no link: for example, when the agent opens two pull requests with one
 * command, Factory records no provenance for them. Also a lost webhook, or a
 * restart during the delivery, sends no event to the card. Then the card
 * stays in Waiting for merges.
 *
 * This worker reads the pull requests of each card in Waiting for merges on
 * GitHub every few minutes, and makes the move that the rules would make
 * (`hotfixMove()`). It queues the move as a decision, as an event rule does,
 * so the board checks of Factory apply. It moves no card in other phases:
 * Forward merge and Disclose end with the outcome of the agent, and the cards
 * in Needs a person or in Waiting for disclosure wait for a person.
 */

import type { ApiRoute } from '@mastra/core/server';
import type { MastraWorker } from '@mastra/core/worker';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory';

import { IssueStatusWorker } from '../issue-status.ts';
import { hotfixMove, type HotfixRulesOptions } from './rules.ts';
import type { HotfixStatus } from './status.ts';
import type { RejectedIssue } from './issue.ts';

const NAME = 'hotfix-sweep';
const DEFAULT_INTERVAL_MS = 10 * 60_000;

/**
 * The parts of a card that the sweep reads. The real type is Card in
 * `@mastra/factory`. It is not a public API, so a Factory upgrade can change it.
 */
export interface SweepCard {
  id: string;
  orgId: string;
  factoryProjectId: string;
  board: string | null;
  stages: readonly string[];
  revision: number;
  externalSource: { type: string; url?: string } | null;
}

/** The kept cards of Factory (KeptCards in `@mastra/factory`). */
export interface SweepCardSource {
  projects(): Promise<ReadonlyArray<{ id: string; orgId: string }>>;
  cards(scope: { orgId: string; factoryProjectId: string }): Promise<readonly SweepCard[]>;
}

/** The rule decision that the sweep queues, in the form of Factory's `commitRuleEvaluation()`. */
export interface SweepEvaluation {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  ingress: { identity: string };
  expectedRevision: number;
  actor: Record<string, unknown>;
  outcome: { status: 'accepted' };
  decisions: Record<string, unknown>[];
  causalChain: [];
  now: Date;
}

/** The work items of Factory (WorkItemsStorage in `@mastra/factory`). */
export interface SweepStorage {
  get(input: { orgId: string; id: string }): Promise<SweepCard | null>;
  commitRuleEvaluation(input: SweepEvaluation): Promise<{ status: string }>;
}

export type SweepRules = Pick<HotfixRulesOptions, 'boardKey' | 'phases' | 'issueOf' | 'status' | 'enabled'>;

/** Moves each card in Waiting for merges whose pull requests are all merged, or one is closed. Returns the moves, for tests. */
export async function sweepHotfixCards(deps: { cards: SweepCardSource; storage: SweepStorage; rules: SweepRules; now?: () => Date }): Promise<string[]> {
  const { rules } = deps;
  if (rules.enabled?.() === false) return [];
  const moves: string[] = [];
  for (const project of await deps.cards.projects()) {
    for (const kept of await deps.cards.cards({ orgId: project.orgId, factoryProjectId: project.id })) {
      if (kept.board !== rules.boardKey || kept.stages[0] !== rules.phases.merging) continue;
      const issue = rules.issueOf(issueUrl(kept));
      if (!issue) continue;
      let status: HotfixStatus | RejectedIssue;
      try {
        status = await rules.status(issue);
      } catch (error) {
        console.warn(`[${NAME}] Could not read the pull requests of issue #${issue.number}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!('stage' in status)) continue;
      const move = hotfixMove(status, null, rules.phases.merging, rules.phases);
      if (!move) continue;
      // The kept cards can be old. Read the card before the write, and move it only when it did not change.
      const card = await deps.storage.get({ orgId: kept.orgId, id: kept.id });
      if (!card || card.board !== rules.boardKey || card.stages[0] !== rules.phases.merging) continue;
      const identity = `${NAME}:${card.id}:${card.revision}:${move.stage}`;
      const committed = await deps.storage.commitRuleEvaluation({
        orgId: card.orgId,
        factoryProjectId: card.factoryProjectId,
        workItemId: card.id,
        ingress: { identity },
        expectedRevision: card.revision,
        actor: { type: 'system', id: NAME },
        outcome: { status: 'accepted' },
        decisions: [{ type: 'transition', idempotencyKey: identity, board: rules.boardKey, stage: move.stage, message: { text: move.text } }],
        causalChain: [],
        now: deps.now?.() ?? new Date(),
      });
      if (committed.status !== 'committed') continue;
      const change = `Moved the card of issue #${issue.number} to ${move.stage}`;
      console.info(`[${NAME}] ${change}: no event of GitHub moved it. ${move.text}`);
      moves.push(change);
    }
  }
  return moves;
}

function issueUrl(card: SweepCard): { url: string | null } {
  const source = card.externalSource;
  return { url: source?.type === 'issue' ? (source.url ?? null) : null };
}

/** Runs sweepHotfixCards() every `intervalMs`. */
export class HotfixSweepIntegration implements FactoryIntegration {
  readonly id = NAME;
  readonly #rules: SweepRules;
  readonly #intervalMs: number;

  constructor(rules: SweepRules, options: { intervalMs?: number } = {}) {
    this.#rules = rules;
    this.#intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  routes(): ApiRoute[] {
    return [];
  }

  workers(ctx: IntegrationContext): MastraWorker[] {
    const cards = ctx.runtime?.keptCards;
    const storage = ctx.runtime?.workItems;
    if (!cards || !storage) {
      console.warn(`[${NAME}] Factory gives no cards to workers, so no sweep looks for hotfix cards that wait for merges.`);
      return [];
    }
    const rules = this.#rules;
    return [
      new IssueStatusWorker(() => sweepHotfixCards({ cards, storage, rules }), {
        name: NAME,
        intervalMs: this.#intervalMs,
        overlapMs: 0,
        now: () => new Date(),
      }),
    ];
  }

  diagnostics(): Record<string, unknown> {
    return { configured: true, boardKey: this.#rules.boardKey, phase: this.#rules.phases.merging, intervalMs: this.#intervalMs };
  }
}
