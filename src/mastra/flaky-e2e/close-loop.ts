import { noMentions } from '../findings/finding.ts';
import { messageOf } from './collect.ts';
import type { FlakyE2EGithub } from './github.ts';
import type { FiledIssues } from './plan.ts';
import { countsAsFlaky } from './retries.ts';
import { FLAKY_E2E_SOURCE } from './score.ts';
import type { E2EHistoryStore } from './store.ts';

/** The days after the fix merged before the input checks the test. */
export const CLOSE_AFTER_DAYS = 14;
/** The input decides only from this many runs after the fix, or more. */
export const MIN_RUNS_AFTER_FIX = 10;

const DAY_MS = 24 * 60 * 60_000;
const MAX_RUN_LINKS = 5;

export interface LoopCheck {
  issueNumber: number;
  fixPr: number;
  /** `fixed` or `still-flaky`: the input recorded it. Another value: the input checks again on a later day. */
  result: 'fixed' | 'still-flaky' | 'too-few-runs' | 'no-history';
  runs: number;
  flakyRuns: number;
  /** What the input did on GitHub, or would do in a dry run. */
  actions: string[];
}

/**
 * Checks each issue of the input whose last fix merged at least
 * CLOSE_AFTER_DAYS days ago, one time for each fix:
 * - no flaky run since the merge: comments with the numbers and closes the issue,
 * - a flaky run since the merge: comments with the numbers, and opens the
 *   issue again when it is closed.
 * In a dry run, it changes nothing on GitHub.
 */
export async function closeTheLoop(
  deps: { github: FlakyE2EGithub; history: E2EHistoryStore; findings: FiledIssues },
  options: { now: Date; dryRun: boolean },
): Promise<{ checks: LoopCheck[]; errors: string[] }> {
  const checks: LoopCheck[] = [];
  const errors: string[] = [];
  const done = new Set((await deps.history.checks(options.dryRun)).map(check => `${check.issueNumber}#${check.fixPr}`));
  const firstRunAt = await deps.history.firstRunAt();

  for (const { fingerprint, issueNumber } of await deps.findings.filedIssues(FLAKY_E2E_SOURCE)) {
    try {
      const status = await deps.github.issue(issueNumber);
      const fix = status?.fixes.at(-1);
      if (!status || !fix) continue;
      const days = Math.floor((options.now.getTime() - fix.mergedAt.getTime()) / DAY_MS);
      if (days < CLOSE_AFTER_DAYS || done.has(`${issueNumber}#${fix.number}`)) continue;

      const check: LoopCheck = { issueNumber, fixPr: fix.number, result: 'no-history', runs: 0, flakyRuns: 0, actions: [] };
      checks.push(check);
      // The history must start before the merge. Else it cannot show that the test had no flaky run.
      if (!firstRunAt || firstRunAt.getTime() > fix.mergedAt.getTime() + DAY_MS) continue;

      const runs = new Set((await deps.history.runsSince(fix.mergedAt)).map(run => `${run.repository}#${run.runId}#${run.runAttempt}`));
      const flaky = (await deps.history.attemptsOf([fingerprint]))
        .filter(attempt => attempt.runCreatedAt >= fix.mergedAt && countsAsFlaky(attempt))
        .sort((a, b) => b.runCreatedAt.getTime() - a.runCreatedAt.getTime());
      const flakyRuns = new Map(flaky.map(attempt => [`${attempt.repository}#${attempt.runId}#${attempt.runAttempt}`, attempt]));
      check.runs = runs.size;
      check.flakyRuns = flakyRuns.size;
      if (runs.size < MIN_RUNS_AFTER_FIX) {
        check.result = 'too-few-runs';
        continue;
      }

      const merged = `The fix [#${fix.number}](${fix.url}) merged on ${day(fix.mergedAt)}, ${days} days ago.`;
      if (flakyRuns.size === 0) {
        check.result = 'fixed';
        if (status.state === 'open') {
          check.actions.push('comment', 'close');
          if (!options.dryRun) {
            await deps.github.comment(
              issueNumber,
              [
                `${merged} Since then, the E2E suite ran ${runs.size} times, and this test had no flaky result.`,
                '',
                `The \`${FLAKY_E2E_SOURCE}\` input of the OpenCRVS factory closes this issue. If the test becomes flaky again, the input files a new issue with a link to this one.`,
              ].join('\n'),
            );
            await deps.github.setIssueState(issueNumber, 'closed');
          }
        }
      } else {
        check.result = 'still-flaky';
        check.actions.push('comment');
        if (status.state === 'closed') check.actions.push('reopen');
        if (!options.dryRun) {
          const links = [...flakyRuns.values()].slice(0, MAX_RUN_LINKS).map(attempt => `- [${day(attempt.runCreatedAt)}: run ${attempt.runId}](${attempt.runUrl})`);
          await deps.github.comment(
            issueNumber,
            noMentions(
              [
                `${merged} Since then, this test was flaky in ${flakyRuns.size} of ${runs.size} E2E runs. The fix did not stop the problem, so this issue stays open.`,
                ...(status.state === 'closed' ? ['', `The \`${FLAKY_E2E_SOURCE}\` input of the OpenCRVS factory opens this issue again.`] : []),
                '',
                ...links,
              ].join('\n'),
            ),
          );
          if (status.state === 'closed') await deps.github.setIssueState(issueNumber, 'open');
        }
      }
      await deps.history.saveCheck({ issueNumber, fixPr: fix.number, dryRun: options.dryRun, result: check.result });
    } catch (error) {
      errors.push(`Could not check the issue #${issueNumber}: ${messageOf(error)}`);
    }
  }
  return { checks, errors };
}

function day(time: Date): string {
  return time.toISOString().slice(0, 10);
}
