import type { FindingInput } from '../findings/finding.ts';
import { messageOf } from './collect.ts';
import type { FlakyE2EGithub, IssueStatus } from './github.ts';
import { countsAsFlaky } from './retries.ts';
import { FLAKY_E2E_SOURCE, scoreTests, toFinding, type FindingContext, type TestScore } from './score.ts';
import type { E2EHistoryStore, StoredAttempt } from './store.ts';

/** The issues that fileFinding filed for an input. PgFindingStore reads them from the findings table. */
export interface FiledIssues {
  filedIssues(source: string): Promise<Array<{ fingerprint: string; issueNumber: number }>>;
}

export interface PlanOptions {
  now: Date;
  windowDays: number;
  threshold: number;
  dryRun: boolean;
}

/** A test over the threshold, and what the input does with it. */
export interface PlannedTest {
  fingerprint: string;
  title: string;
  flakyRuns: number;
  runs: number;
  rate: number;
  timeLostMs: number;
  issueNumber: number | null;
  /** `file`: the input gives it to fileFinding. Another value tells why it does not. */
  decision: 'file' | 'below-threshold-after-fix' | 'no-new-runs';
  note: string;
}

export interface Plan {
  windowStart: Date;
  /** The runs in the window that the history has. */
  runs: number;
  /** The tests with more than one attempt in a run of the window. */
  testsWithRetries: number;
  tests: PlannedTest[];
  /** The fileFinding inputs, in the order of `filed`. */
  findings: FindingInput[];
  /** For each finding: the newest flaky run that it has. */
  filed: Array<{ fingerprint: string; newestRunAt: Date }>;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Scores the tests in the window and decides what to give to fileFinding:
 * - a test with no issue: a finding, so fileFinding files an issue,
 * - a test with an issue that has a merged fix, or that is closed: the score
 *   counts only the runs after the fix or the close, so old runs cannot file
 *   a regression or reopen the work,
 * - a test with an issue that has no new flaky run since the last report:
 *   nothing, so that the issue does not get the same comment each day.
 */
export async function planFindings(
  deps: { github: FlakyE2EGithub; history: E2EHistoryStore; findings: FiledIssues },
  options: PlanOptions,
): Promise<Plan> {
  const windowStart = new Date(options.now.getTime() - options.windowDays * DAY_MS);
  const [runs, attempts] = await Promise.all([deps.history.runsSince(windowStart), deps.history.attemptsSince(windowStart)]);
  const scores = scoreTests(attempts, runs, windowStart).filter(score => score.flakyRuns >= options.threshold);
  const fingerprints = scores.map(score => score.fingerprint);
  const [issues, reports, history] = await Promise.all([
    deps.findings.filedIssues(FLAKY_E2E_SOURCE),
    deps.history.lastReports(fingerprints, options.dryRun),
    deps.history.attemptsOf(fingerprints),
  ]);
  const issueOf = new Map(issues.map(({ fingerprint, issueNumber }) => [fingerprint, issueNumber]));

  const plan: Plan = { windowStart, runs: new Set(runs.map(run => `${run.repository}#${run.runId}#${run.runAttempt}`)).size, testsWithRetries: new Set(attempts.map(a => a.fingerprint)).size, tests: [], findings: [], filed: [] };
  for (const windowScore of scores) {
    let score: TestScore = windowScore;
    const issueNumber = issueOf.get(score.fingerprint) ?? null;
    const status = issueNumber ? await issueStatus(deps.github, issueNumber) : null;
    const countsFrom = countFrom(status);
    if (countsFrom && countsFrom.at > windowStart) {
      const after = scoreTests(
        attempts.filter(attempt => attempt.fingerprint === score.fingerprint),
        runs,
        countsFrom.at,
      )[0];
      if (!after || after.flakyRuns < options.threshold) {
        plan.tests.push(row(score, issueNumber, 'below-threshold-after-fix', `${after?.flakyRuns ?? 0} flaky runs since ${day(countsFrom.at)}, ${countsFrom.reason}.`));
        continue;
      }
      score = after;
    }
    const report = reports.get(score.fingerprint);
    if (report && score.newestRunAt <= report.lastRunAt) {
      plan.tests.push(row(score, issueNumber, 'no-new-runs', `No new flaky run since the last report, which had the runs up to ${day(report.lastRunAt)} (${report.action}).`));
      continue;
    }
    const context: FindingContext = {
      windowDays: options.windowDays,
      dryRun: options.dryRun,
      firstFlaky: firstFlaky(history, score.fingerprint),
      ...(countsFrom && countsFrom.at > windowStart ? { countsFrom } : {}),
    };
    plan.tests.push(row(score, issueNumber, 'file', issueNumber ? `Issue #${issueNumber}${status ? ` is ${status.state}` : ''}.` : 'No issue yet.'));
    plan.findings.push(toFinding(score, context));
    plan.filed.push({ fingerprint: score.fingerprint, newestRunAt: score.newestRunAt });
  }
  return plan;
}

/** GitHub can fail for one issue. Then fileFinding decides with what it reads itself. */
async function issueStatus(github: FlakyE2EGithub, issueNumber: number): Promise<IssueStatus | null> {
  try {
    return await github.issue(issueNumber);
  } catch (error) {
    console.warn(`[flaky-e2e] Could not read the issue #${issueNumber}: ${messageOf(error)}`);
    return null;
  }
}

/** From when the score counts for a test with an issue: after its last merged fix, and after the issue closed. */
function countFrom(status: IssueStatus | null): { at: Date; reason: string } | null {
  if (!status) return null;
  const fix = status.fixes.at(-1);
  const closed = status.state === 'closed' ? status.closedAt : null;
  if (closed && (!fix || closed >= fix.mergedAt)) return { at: closed, reason: `when the issue #${status.number} closed` };
  if (fix) return { at: fix.mergedAt, reason: `when the fix #${fix.number} merged` };
  return null;
}

function firstFlaky(history: readonly StoredAttempt[], fingerprint: string): StoredAttempt | null {
  let first: StoredAttempt | null = null;
  for (const attempt of history) {
    if (attempt.fingerprint !== fingerprint || !countsAsFlaky(attempt)) continue;
    if (!first || attempt.runCreatedAt < first.runCreatedAt) first = attempt;
  }
  return first;
}

function row(score: TestScore, issueNumber: number | null, decision: PlannedTest['decision'], note: string): PlannedTest {
  return {
    fingerprint: score.fingerprint,
    title: score.title,
    flakyRuns: score.flakyRuns,
    runs: score.runs,
    rate: score.rate,
    timeLostMs: score.timeLostMs,
    issueNumber,
    decision,
    note,
  };
}

function day(time: Date): string {
  return time.toISOString().slice(0, 10);
}
