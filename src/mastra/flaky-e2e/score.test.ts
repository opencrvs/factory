import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { findingInputSchema, renderFindingBody } from '../findings/finding.ts';
import { fingerprintOf, parseRetries } from './retries.ts';
import { duration, reproduction, scoreTests, toFinding } from './score.ts';
import type { StoredAttempt, StoredRun } from './store.ts';
import { fixture } from './test-support.ts';

const NOW = new Date('2026-12-16T04:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60_000);
const SINCE = daysAgo(7);

function run(runId: number, createdAt: Date, mainline: boolean): StoredRun {
  return {
    repository: mainline ? 'opencrvs/opencrvs-testland-infrastructure' : 'opencrvs/opencrvs-core',
    runId,
    runAttempt: 1,
    workflow: mainline ? 'deploy-and-e2e.yml' : 'deploy-to-feature-environment.yml',
    event: mainline ? 'repository_dispatch' : 'pull_request',
    branch: mainline ? 'develop' : 'feature',
    headSha: mainline ? 'bbaabcf' : 'abc123',
    prNumber: mainline ? null : 14700 + runId,
    conclusion: 'success',
    mainline,
    url: `https://github.com/example/actions/runs/${runId}`,
    createdAt,
    artifacts: 20,
  };
}

/** The records of the real retries.json files, in a stored run. */
function attemptsOf(fixtureName: string, stored: StoredRun, shard = 18): StoredAttempt[] {
  return parseRetries(fixture(fixtureName).toString('utf8')).tests.map(test => ({
    repository: stored.repository,
    runId: stored.runId,
    runAttempt: stored.runAttempt,
    shard,
    file: test.file,
    line: test.line ?? null,
    title: test.title,
    fingerprint: fingerprintOf(test.file, test.title),
    outcome: test.outcome,
    attempts: test.attempts,
    firstError: test.firstError,
    retryCostMs: test.retryCostMs,
    mainline: stored.mainline,
    branch: stored.branch,
    headSha: stored.headSha,
    prNumber: stored.prNumber,
    runUrl: stored.url,
    reportUrl: `${stored.url}/artifacts/9${stored.runId}`,
    runCreatedAt: stored.createdAt,
  }));
}

const CERTIFIED_COPIES = 'packages/testland/e2e/testcases/print-certificate/death/36.01-02-validation-of-printing-certificate.spec.ts › Certified copies';
const SPOUSE_AGE = 'packages/testland/e2e/testcases/print-certificate/death/36.01-02-validation-of-printing-certificate.spec.ts › Certified copies renders spouse age correctly';

describe('scoreTests', () => {
  test('on pull request runs, counts only the flaky result, not a test that failed every attempt', () => {
    const runs = [run(1, daysAgo(1), false), run(2, daysAgo(2), false), run(3, daysAgo(3), false)];
    const attempts = runs.flatMap(stored => attemptsOf('retries-v1-develop.json', stored));

    const scores = scoreTests(attempts, runs, SINCE);

    assert.deepEqual(
      scores.map(({ fingerprint, flakyRuns, runs: count, failedRuns }) => ({ fingerprint, flakyRuns, runs: count, failedRuns })),
      [{ fingerprint: SPOUSE_AGE, flakyRuns: 3, runs: 3, failedRuns: 0 }],
    );
  });

  test('on develop runs, also counts a test that failed every attempt', () => {
    const runs = [run(1, daysAgo(1), true), run(2, daysAgo(2), true), run(3, daysAgo(3), false), run(4, daysAgo(4), false)];
    const attempts = runs.slice(0, 2).flatMap(stored => attemptsOf('retries-v1-develop.json', stored));

    const scores = scoreTests(attempts, runs, SINCE);
    const certified = scores.find(score => score.fingerprint === CERTIFIED_COPIES)!;

    assert.equal(certified.flakyRuns, 2);
    assert.equal(certified.mainlineRuns, 2);
    assert.equal(certified.failedRuns, 2);
    assert.equal(certified.runs, 4);
    assert.equal(certified.rate, 0.5);
    assert.equal(certified.timeLostMs, 2 * 56552);
    assert.deepEqual(certified.errors, [{ message: 'TypeError: path.join is not a function', runs: 2 }]);
  });

  test('counts only the runs in the window, and the newest run first', () => {
    const runs = [run(1, daysAgo(1), false), run(2, daysAgo(6), false), run(3, daysAgo(8), false)];
    const attempts = runs.flatMap(stored => attemptsOf('retries-v1-pull-request.json', stored));

    const [score] = scoreTests(attempts, runs, SINCE);

    assert.equal(score?.flakyRuns, 2);
    assert.equal(score?.runs, 2);
    assert.deepEqual(
      score?.flaky.map(attempt => attempt.runId),
      [1, 2],
    );
    assert.equal(score?.newestRunAt.toISOString(), daysAgo(1).toISOString());
  });
});

describe('toFinding', () => {
  const runs = [run(1, daysAgo(1), true), run(2, daysAgo(2), false), run(3, daysAgo(3), false), run(4, daysAgo(4), false)];
  const attempts = runs.flatMap(stored => attemptsOf('retries-v0.json', stored));
  const [score] = scoreTests(attempts, runs, SINCE);
  const finding = toFinding(score!, { windowDays: 7, dryRun: true, firstFlaky: attempts.at(-1)! });

  test('is a valid fileFinding input of the flaky kind, with the fingerprint and the title of the test', () => {
    assert.doesNotThrow(() => findingInputSchema.parse(finding));
    assert.equal(finding.source, 'flaky-e2e');
    assert.equal(finding.kind, 'flaky');
    assert.equal(finding.dryRun, true);
    assert.equal(finding.fingerprint, fingerprintOf(score!.file, score!.title));
    assert.equal(finding.title, "Flaky E2E test: 'Birth Certificate Certified Copy' shows the signatures of the informant, the declarer and the certifier");
  });

  test('has the counts, the time lost, the first flaky run and the error lines in the evidence', () => {
    assert.match(finding.evidence.text, /\| Runs with a flaky result \| 4 of 4 \(100%\) \|/);
    assert.match(finding.evidence.text, /\| Of these, runs of develop \| 1 \|/);
    assert.match(finding.evidence.text, /\| Time lost to retries \| 5 min \|/);
    assert.match(finding.evidence.text, /\| First flaky run in the history of the input \| 2026-12-12, \[pull request #14704\]/);
    assert.match(finding.evidence.text, /\| 4 \| `TRPCClientError: Conditions for action: CUSTOM were not met, action cannot be performed` \|/);
  });

  test('links at most 5 runs, newest first, and one HTML report where the retry with the trace failed', () => {
    assert.deepEqual(
      finding.evidence.links.map(({ label }) => label),
      [
        '2026-12-15: develop at bbaabcf, flaky',
        '2026-12-14: pull request #14702, flaky',
        '2026-12-13: pull request #14703, flaky',
        '2026-12-12: pull request #14704, flaky',
        'HTML report with the trace: develop at bbaabcf, shard 18',
      ],
    );
    assert.equal(finding.evidence.links.at(-1)?.url, 'https://github.com/example/actions/runs/1/artifacts/91');
  });

  test('names a pull request run that has no pull request number by its branch', () => {
    const [noNumber] = scoreTests(
      attempts.map(attempt => ({ ...attempt, prNumber: null, mainline: false, branch: 'fix/backup-dump' })),
      runs,
      SINCE,
    );
    const links = toFinding(noNumber!, { windowDays: 7, dryRun: true, firstFlaky: null }).evidence.links;
    assert.equal(links[0]?.label, '2026-12-15: branch fix/backup-dump, flaky');
  });

  test('renders into the shared issue body', () => {
    const body = renderFindingBody(finding);
    assert.match(body, /## Evidence\n\n\| \| \|/);
    assert.match(body, /## Fingerprint\n\n`packages\/testland\/e2e\/testcases\/print-certificate\/birth\/certified-copy-signatures\.spec\.ts › /);
  });
});

describe('reproduction', () => {
  test('runs the test 30 times with no retries from packages/testland, with the title as a quoted pattern', () => {
    const text = reproduction({
      file: 'packages/testland/e2e/testcases/events-rest-api/events-notify.spec.ts',
      title: "POST /api/events/events/{eventId}/notify › Registrar can't reject (an) event",
    });

    assert.match(text, /^cd packages\/testland$/m);
    assert.match(
      text,
      /^npx playwright test e2e\/testcases\/events-rest-api\/events-notify\.spec\.ts -g 'Registrar can'\\''t reject \\\(an\\\) event' --repeat-each=30 --retries=0$/m,
    );
  });
});

describe('duration', () => {
  test('gives seconds, minutes or hours', () => {
    assert.equal(duration(42_990), '43 s');
    assert.equal(duration(5 * 60_000 + 20_000), '5 min');
    assert.equal(duration(65 * 60_000), '1 h 5 min');
  });
});
