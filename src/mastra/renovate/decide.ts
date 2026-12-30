import type { RenovateConfig } from './config.ts';
import type { Check, MergeState, RenovatePullRequest } from './github.ts';
import { checkName } from './facts.ts';
import type { Prescreen } from './store.ts';
import { problemOf } from './tools.ts';

export const WORKER_PHASES = { intake: 'intake', prescreen: 'prescreen', mergeNow: 'merge-now', close: 'close', needsPerson: 'needs-person' } as const;

/**
 * A card that has the start label and still waits in Intake after this time
 * did not get its label event, for example because the server restarted when
 * GitHub sent it. input-gate.ts uses the same time.
 */
export const RESEND_AFTER_MS = 10 * 60_000;

/** What the worker does for one card. */
export type RenovateAction =
  | { type: 'wait'; reason: string }
  | { type: 'start-prescreen' }
  /** Removes the start label and adds it again, so that GitHub sends the label event again. */
  | { type: 'resend-start-label' }
  /** Asks a person in Slack to merge. The worker never merges. */
  | { type: 'ask-to-merge'; approved: boolean }
  | { type: 'close' }
  | { type: 'rerun-failed-jobs'; runIds: number[] }
  | { type: 'move'; to: 'prescreen' | 'needs-person'; reason: string; urgent: boolean };

/** Everything that a decision needs. The worker reads it, so that decide() is only rules. */
export interface Situation {
  phase: string;
  /** A person, and not the agent, put the card in this phase. */
  movedByPerson: boolean;
  /** The card was in another phase before. */
  hasLeftIntake: boolean;
  /** How long the worker has seen the card in Intake with the start label. 0 the first time. */
  labelWaitMs: number;
  pullRequest: RenovatePullRequest;
  /** The checks of the head commit, without the prescreen workflow. */
  checks: Check[];
  /** The attempt of each workflow run that has a failed check. */
  attempts: ReadonlyMap<number, number>;
  merge: MergeState;
  prescreen: Prescreen | null;
}

/** The workflow run of a check, or null for a check that is not from GitHub Actions. */
export function runIdOf(check: Check): number | null {
  const match = /\/actions\/runs\/(\d+)/.exec(check.url ?? '');
  return match ? Number(match[1]) : null;
}

/** The checks that CI still waits for. A required check that did not start yet counts too. */
function pendingChecks(checks: Check[], config: RenovateConfig): string[] {
  const missing = config.requiredChecks.filter(name => !checks.some(check => check.name === name));
  return [...checks.filter(check => !check.done).map(checkName), ...missing];
}

function wait(reason: string): RenovateAction {
  return { type: 'wait', reason };
}

function toPerson(reason: string, urgent = false): RenovateAction {
  return { type: 'move', to: 'needs-person', reason, urgent };
}

/** Why the saved verdict does not allow the action of this phase, or null when it does. */
function verdictProblem({ phase, movedByPerson, pullRequest, checks, merge, prescreen }: Situation, config: RenovateConfig): RenovateAction | null {
  if (!prescreen?.verdict) return toPerson('No verdict is saved for this pull request.');
  const conflicts = merge.mergeable === 'CONFLICTING';
  // Renovate does not rebase by itself in opencrvs-core (`rebaseWhen: never`). This rule comes before
  // CI and the review, because the rebase makes a new commit.
  if (conflicts && phase === WORKER_PHASES.mergeNow) {
    return toPerson('The pull request has conflicts. Select the rebase checkbox in its description, and move the card to Prescreen after the new commit.', true);
  }
  if (prescreen.headSha !== pullRequest.headSha) {
    // The agent uses the CI result. GitHub starts no CI for a pull request with conflicts.
    const pending = pendingChecks(checks, config);
    if (pending.length > 0 && !conflicts) return wait(`The pull request has a new commit, and CI is not complete: ${pending.join(', ')}.`);
    return { type: 'move', to: 'prescreen', reason: 'The pull request has a new commit after the verdict.', urgent: false };
  }
  // A person can decide against the verdict. The agent cannot report another outcome than it saved.
  if (prescreen.verdict !== phase && !movedByPerson) return toPerson(`The saved verdict is "${prescreen.verdict}", but the card is in "${phase}".`);
  return null;
}

function decideMerge(situation: Situation, config: RenovateConfig): RenovateAction {
  const { checks, attempts, merge, prescreen } = situation;
  const pending = pendingChecks(checks, config);
  if (pending.length > 0) return wait(`CI is not complete: ${pending.join(', ')}.`);

  const failed = checks.filter(check => check.failed);
  if (failed.length > 0) {
    const names = failed.map(checkName).join(', ');
    const runIds = [...new Set(failed.map(runIdOf))];
    const firstAttempts = runIds.filter((id): id is number => id !== null && (attempts.get(id) ?? 1) === 1);
    // The rerun helps only when every failed check gets another try.
    if (firstAttempts.length === runIds.length) return { type: 'rerun-failed-jobs', runIds: firstAttempts };
    return toPerson(`CI is red after a rerun: ${names}.`, true);
  }
  if (merge.reviewDecision === 'CHANGES_REQUESTED') return toPerson('A reviewer requested changes.', true);
  if (merge.mergeable === 'UNKNOWN') return wait('GitHub does not know yet if the pull request can merge.');
  if (prescreen?.mergeAskedAt) return wait('The factory asked in Slack to merge it.');
  return { type: 'ask-to-merge', approved: merge.reviewDecision === 'APPROVED' };
}

/** The rules of the worker. It reads nothing and changes nothing. */
export function decide(situation: Situation, config: RenovateConfig, startLabel: string): RenovateAction {
  const { phase, pullRequest, checks, hasLeftIntake, labelWaitMs } = situation;
  // The intake routes move the card of a merged or closed pull request.
  const problem = problemOf(pullRequest, config);
  if (problem) return wait(problem);

  if (phase === WORKER_PHASES.intake) {
    if (hasLeftIntake) return wait('The card came back to Intake, so a person starts it.');
    if (pullRequest.labels.includes(startLabel)) {
      return labelWaitMs >= RESEND_AFTER_MS ? { type: 'resend-start-label' } : wait(`The pull request has the label ${startLabel}. The intake route moves the card.`);
    }
    // Red CI is complete too: the agent uses the failures as evidence.
    const pending = pendingChecks(checks, config);
    return pending.length > 0 ? wait(`CI is not complete: ${pending.join(', ')}.`) : { type: 'start-prescreen' };
  }
  if (phase === WORKER_PHASES.mergeNow) return verdictProblem(situation, config) ?? decideMerge(situation, config);
  if (phase === WORKER_PHASES.close) return verdictProblem(situation, config) ?? { type: 'close' };
  return wait('No work for the worker in this phase.');
}
