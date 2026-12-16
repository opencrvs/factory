import { MAX_EVIDENCE_TEXT, type FindingInput } from '../findings/finding.ts';
import { countsAsFlaky, testName } from './retries.ts';
import type { StoredAttempt, StoredRun } from './store.ts';

/** The name of the input. It is the `source` of its findings and the name in FACTORY_INPUTS_OFF. */
export const FLAKY_E2E_SOURCE = 'flaky-e2e';

/** The score of one test from `since` to now. */
export interface TestScore {
  fingerprint: string;
  file: string;
  title: string;
  since: Date;
  /** The runs that the input read from `since`. Each run runs the whole suite. */
  runs: number;
  /** The runs where the test counts as flaky (see countsAsFlaky). */
  flakyRuns: number;
  /** Of flakyRuns, the runs on develop or a release branch. */
  mainlineRuns: number;
  /** Of mainlineRuns, the runs where every attempt failed. */
  failedRuns: number;
  /** flakyRuns / runs. */
  rate: number;
  /** The time of the failed attempts in the flaky runs. */
  timeLostMs: number;
  /** The first error lines, with the number of flaky runs that had each, most first. */
  errors: Array<{ message: string; runs: number }>;
  /** The attempts that count, newest first. */
  flaky: StoredAttempt[];
  newestRunAt: Date;
}

/** The scores of the tests that had a flaky run from `since`, most flaky runs first. */
export function scoreTests(attempts: readonly StoredAttempt[], runs: readonly StoredRun[], since: Date): TestScore[] {
  const runCount = new Set(runs.filter(run => run.createdAt >= since).map(runKey)).size;
  const byTest = new Map<string, StoredAttempt[]>();
  for (const attempt of attempts) {
    if (attempt.runCreatedAt < since || !countsAsFlaky(attempt)) continue;
    byTest.set(attempt.fingerprint, [...(byTest.get(attempt.fingerprint) ?? []), attempt]);
  }
  const scores = [...byTest.values()].map(flaky => scoreOf(flaky, since, runCount));
  return scores.sort((a, b) => b.flakyRuns - a.flakyRuns || b.timeLostMs - a.timeLostMs || a.fingerprint.localeCompare(b.fingerprint));
}

function scoreOf(attempts: StoredAttempt[], since: Date, runCount: number): TestScore {
  // One record for each run and attempt. The history has no duplicates, but a test can have the same key in two shards.
  const byRun = new Map<string, StoredAttempt>();
  for (const attempt of attempts) byRun.set(runKey(attempt), attempt);
  const flaky = [...byRun.values()].sort((a, b) => b.runCreatedAt.getTime() - a.runCreatedAt.getTime() || b.runId - a.runId);
  const errors = new Map<string, number>();
  for (const attempt of flaky) {
    for (const message of new Set(attempt.attempts.map(({ error }) => normalizeError(error)).filter(Boolean))) {
      errors.set(message, (errors.get(message) ?? 0) + 1);
    }
  }
  const first = flaky[0]!;
  return {
    fingerprint: first.fingerprint,
    file: first.file,
    title: first.title,
    since,
    // A run that the history does not have still counts, so the rate is never more than 1.
    runs: Math.max(runCount, flaky.length),
    flakyRuns: flaky.length,
    mainlineRuns: flaky.filter(attempt => attempt.mainline).length,
    failedRuns: flaky.filter(attempt => attempt.mainline && attempt.outcome === 'unexpected').length,
    rate: flaky.length / Math.max(runCount, flaky.length),
    timeLostMs: flaky.reduce((sum, attempt) => sum + attempt.retryCostMs, 0),
    errors: [...errors].map(([message, runs]) => ({ message, runs })).sort((a, b) => b.runs - a.runs || a.message.localeCompare(b.message)),
    flaky,
    newestRunAt: first.runCreatedAt,
  };
}

function runKey(run: { repository: string; runId: number; runAttempt: number }): string {
  return `${run.repository}#${run.runId}#${run.runAttempt}`;
}

/** The first error line, without colours and extra spaces, and at most 300 characters. */
function normalizeError(error: string): string {
  const line = error.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim();
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/** The context of a finding that the score does not have. */
export interface FindingContext {
  windowDays: number;
  dryRun: boolean;
  /** The oldest run in the history where the test was flaky. Root cause uses it to find the suspect commits. */
  firstFlaky: StoredAttempt | null;
  /** The issue had a fix that merged, so the score counts only the runs after it. */
  countsFrom?: { reason: string; at: Date };
}

/** The most run links in the evidence. */
const MAX_RUN_LINKS = 5;
const MAX_ERROR_LINES = 5;

/** The fileFinding input for a test over the threshold. */
export function toFinding(score: TestScore, context: FindingContext): FindingInput {
  const name = testName(score.title);
  const days = context.windowDays === 1 ? '1 day' : `${context.windowDays} days`;
  return {
    title: truncate(`Flaky E2E test: ${name}`, 200),
    summary: truncate(
      [
        `The E2E test "${score.title}" in \`${score.file}\` is flaky.`,
        `In ${score.flakyRuns} of ${score.runs} E2E runs ${context.countsFrom ? `since ${day(context.countsFrom.at)}` : `in the last ${days}`}, it failed and then passed on a retry${score.failedRuns > 0 ? ', or failed every attempt on develop' : ''}.`,
        `The retries cost ${duration(score.timeLostMs)}.`,
        'A flaky test makes every pull request slower and can hide a real failure.',
      ].join(' '),
      5000,
    ),
    source: FLAKY_E2E_SOURCE,
    kind: 'flaky',
    fingerprint: score.fingerprint,
    evidence: { text: evidenceText(score, context), links: evidenceLinks(score) },
    reproduction: reproduction(score),
    dryRun: context.dryRun,
  };
}

function evidenceText(score: TestScore, context: FindingContext): string {
  const percent = `${Math.round(score.rate * 1000) / 10}%`;
  const rows: Array<[string, string]> = [
    ['Runs with a flaky result', `${score.flakyRuns} of ${score.runs} (${percent})`],
    ['Of these, runs of develop', score.failedRuns > 0 ? `${score.mainlineRuns} (${score.failedRuns} failed every attempt)` : String(score.mainlineRuns)],
    ['Time lost to retries', duration(score.timeLostMs)],
    ['Counted from', context.countsFrom ? `${day(context.countsFrom.at)}, ${context.countsFrom.reason}` : `${day(score.since)} (the last ${context.windowDays} days)`],
  ];
  if (context.firstFlaky) {
    rows.push(['First flaky run in the history of the input', `${day(context.firstFlaky.runCreatedAt)}, [${runLabel(context.firstFlaky)}](${context.firstFlaky.runUrl})`]);
  }
  const lines = [
    '| | |',
    '| --- | --- |',
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
    '',
    'A pull request run counts only when the test failed and then passed, because a pull request can break a test on purpose. A run of develop also counts when every attempt failed.',
  ];
  if (score.errors.length > 0) {
    lines.push('', 'The first error lines of the failed attempts:', '', '| Runs | Error |', '| --- | --- |');
    for (const { message, runs } of score.errors.slice(0, MAX_ERROR_LINES)) lines.push(`| ${runs} | ${codeCell(message)} |`);
    if (score.errors.length > MAX_ERROR_LINES) lines.push('', `${score.errors.length - MAX_ERROR_LINES} other error lines are not shown.`);
  }
  return truncate(lines.join('\n'), MAX_EVIDENCE_TEXT);
}

function evidenceLinks(score: TestScore): FindingInput['evidence']['links'] {
  const links = score.flaky.slice(0, MAX_RUN_LINKS).map(attempt => ({
    label: truncate(`${day(attempt.runCreatedAt)}: ${runLabel(attempt)}, ${attempt.outcome === 'flaky' ? 'flaky' : 'failed every attempt'}`, 200),
    url: attempt.runUrl,
  }));
  // The trace is from the first retry, so a report where the retry failed too shows the failure.
  const withReport = score.flaky.filter(attempt => attempt.reportUrl);
  const report = withReport.find(attempt => attempt.attempts[1] && attempt.attempts[1].status !== 'passed') ?? withReport[0];
  if (report?.reportUrl) {
    links.push({ label: truncate(`HTML report with the trace: ${runLabel(report)}, shard ${report.shard}`, 200), url: report.reportUrl });
  }
  return links;
}

function runLabel(attempt: StoredAttempt): string {
  const attemptText = attempt.runAttempt > 1 ? `, attempt ${attempt.runAttempt}` : '';
  if (attempt.prNumber) return `pull request #${attempt.prNumber}${attemptText}`;
  if (attempt.mainline) return `${attempt.branch ?? 'develop'}${attempt.headSha ? ` at ${attempt.headSha.slice(0, 12)}` : ''}${attemptText}`;
  // GitHub gives no pull request for some runs, for example when the pull request is closed.
  if (attempt.branch) return `branch ${attempt.branch}${attemptText}`;
  return `run ${attempt.runId}${attemptText}`;
}

/** The command that runs the test 30 times with no retries, from packages/testland. */
export function reproduction(score: Pick<TestScore, 'file' | 'title'>): string {
  const file = score.file.replace(/^packages\/testland\//, '');
  const grep = shellQuote(escapeRegExp(testName(score.title)));
  return [
    'Run the test 30 times against an E2E environment, with no retries:',
    '',
    '```sh',
    'cd packages/testland',
    `npx playwright test ${shellQuote(file)} -g ${grep} --repeat-each=30 --retries=0`,
    '```',
  ].join('\n');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function shellQuote(text: string): string {
  return /^[\w./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

/** A table cell with code. A backtick or a pipe would end the code or the cell. */
function codeCell(text: string): string {
  return `\`${text.replace(/`/g, "'").replace(/\|/g, '\\|')}\``;
}

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function day(time: Date): string {
  return time.toISOString().slice(0, 10);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
