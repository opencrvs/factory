import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { createFileFindingTool } from '../findings/file-finding.ts';
import { FakeGithub, MemoryFindingStore } from '../findings/test-support.ts';
import { CLOSE_AFTER_DAYS, closeTheLoop, MIN_RUNS_AFTER_FIX } from './close-loop.ts';
import { E2E_SOURCES } from './github.ts';
import { fingerprintOf } from './retries.ts';
import { FLAKY_E2E_SOURCE } from './score.ts';
import { FakeE2EGithub, fixture, makeZip, MemoryFlakyE2EStore, retryRecord } from './test-support.ts';
import { createFlakyE2EWorkflow, type FlakyE2ESettings, type FlakyE2ESummary } from './workflow.ts';

const [CORE, DEVELOP] = E2E_SOURCES as [(typeof E2E_SOURCES)[number], (typeof E2E_SOURCES)[number]];
const NOW = new Date('2026-12-16T04:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60_000);
const daysAgo = (days: number) => hoursAgo(days * 24);

const FLAKY = retryRecord({ title: 'Birth › declaration is sent for approval' });
const FAILED = retryRecord({ title: 'Birth › declaration is sent for approval', outcome: 'unexpected', error: 'Test timeout of 180000ms exceeded.' });
const OTHER = retryRecord({ file: 'packages/testland/e2e/testcases/death/x.spec.ts', title: 'Death › once flaky' });
const FINGERPRINT = fingerprintOf(FLAKY.file, FLAKY.title);

let e2e: FakeE2EGithub;
let history: MemoryFlakyE2EStore;
let findings: MemoryFindingStore;
let issues: FakeGithub;

function workflow(settings: Partial<FlakyE2ESettings> = {}) {
  return createFlakyE2EWorkflow({
    github: e2e,
    history,
    findings,
    fileFinding: createFileFindingTool({ store: findings, github: issues, now: () => NOW }),
    settings: { dryRun: true, runHourUtc: 4, threshold: 3, windowDays: 7, ...settings },
    now: () => NOW,
  });
}

async function run(settings: Partial<FlakyE2ESettings> = {}, inputData: { lookbackHours?: number; dryRun?: boolean } = {}): Promise<FlakyE2ESummary> {
  const result = await (await workflow(settings).createRun()).start({ inputData });
  assert.equal(result.status, 'success', JSON.stringify(result.status === 'failed' ? result.error : result.status));
  return result.result as FlakyE2ESummary;
}

beforeEach(() => {
  e2e = new FakeE2EGithub();
  history = new MemoryFlakyE2EStore(() => NOW);
  findings = new MemoryFindingStore(() => NOW);
  issues = new FakeGithub(14800);
  // Three pull request runs where the test is flaky, one where a pull request breaks it, and one more flaky test.
  e2e.addRun(CORE, { id: 101, createdAt: hoursAgo(30), event: 'pull_request', pullRequests: [14750] }, [{ shard: 1, tests: [FLAKY] }, { shard: 2 }]);
  e2e.addRun(CORE, { id: 102, createdAt: hoursAgo(20), event: 'pull_request', pullRequests: [14751] }, [{ shard: 1, tests: [FLAKY, OTHER] }, { shard: 2 }]);
  e2e.addRun(CORE, { id: 103, createdAt: hoursAgo(10), event: 'pull_request', pullRequests: [14752], conclusion: 'failure' }, [{ shard: 1, tests: [FAILED] }]);
  e2e.addRun(CORE, { id: 104, createdAt: hoursAgo(5), event: 'pull_request', pullRequests: [14753] }, [{ shard: 1, tests: [FLAKY] }]);
  // A cancelled run, and a run older than the 48 hours of the daily run.
  e2e.addRun(CORE, { id: 105, createdAt: hoursAgo(4), conclusion: 'cancelled' }, [{ shard: 1, tests: [FLAKY] }]);
  e2e.addRun(CORE, { id: 99, createdAt: hoursAgo(60) }, [{ shard: 1, tests: [FLAKY] }]);
  // A develop run where the test failed every attempt, with the real retries.json in schema version 0.
  e2e.addRun(
    DEVELOP,
    { id: 201, createdAt: hoursAgo(12), event: 'repository_dispatch', branch: 'develop', title: 'E2E by cibelius (core: bbaabcf)', conclusion: 'failure' },
    [{ shard: 3, tests: [FAILED] }, { shard: 4, raw: makeV0() }],
  );
});

/** The real retries.json of a develop run, in schema version 0. */
function makeV0(): Uint8Array {
  return makeZip({ 'retries.json': fixture('retries-v0.json') });
}

describe('the flaky-e2e workflow', () => {
  test('in a dry run, reads the runs of 48 hours, keeps the history, and gives each test over the threshold to fileFinding', async () => {
    const summary = await run();

    assert.equal(summary.dryRun, true);
    assert.equal(summary.runsListed, 5, 'the completed runs of 48 hours, without the cancelled one');
    assert.equal(summary.runAttemptsRead, 5);
    assert.equal(summary.artifactsRead, 8);
    assert.equal(history.runs.length, 5);
    assert.deepEqual(
      summary.overThreshold.map(({ fingerprint, flakyRuns, runs, decision }) => ({ fingerprint, flakyRuns, runs, decision })),
      // Three flaky pull request runs and one failed develop run. The failed pull request run does not count.
      [{ fingerprint: FINGERPRINT, flakyRuns: 4, runs: 5, decision: 'file' }],
    );
    assert.deepEqual(
      summary.filings.map(({ fingerprint, action, wouldDo }) => ({ fingerprint, action, wouldDo })),
      [{ fingerprint: FINGERPRINT, action: 'dry-run', wouldDo: 'created' }],
    );
    assert.equal(issues.writes, 0, 'a dry run changes nothing on GitHub');
    assert.equal(e2e.writes, 0);
    assert.deepEqual(summary.problems, []);
  });

  test('a second run reads no run again, and does not report a test with no new flaky run', async () => {
    await run();
    const downloads = e2e.downloads;

    const second = await run();

    assert.equal(second.runAttemptsRead, 0);
    assert.equal(e2e.downloads, downloads);
    assert.deepEqual(
      second.overThreshold.map(({ decision }) => decision),
      ['no-new-runs'],
    );
    assert.deepEqual(second.filings, []);

    e2e.addRun(CORE, { id: 106, createdAt: hoursAgo(1), pullRequests: [14754] }, [{ shard: 1, tests: [FLAKY] }]);
    const third = await run();
    assert.equal(third.runAttemptsRead, 1);
    assert.deepEqual(
      third.overThreshold.map(({ flakyRuns, decision }) => ({ flakyRuns, decision })),
      [{ flakyRuns: 5, decision: 'file' }],
    );
  });

  test('without the dry run, fileFinding files the issue', async () => {
    const summary = await run({ dryRun: false });

    assert.equal(summary.filings[0]?.action, 'created');
    assert.equal(issues.issues.get(14800)?.title, 'Flaky E2E test: declaration is sent for approval');
    assert.match(issues.issues.get(14800)?.body ?? '', /\| Runs with a flaky result \| 4 of 5 \(80%\) \|/);
    assert.equal((await findings.filedIssues(FLAKY_E2E_SOURCE))[0]?.issueNumber, 14800);
  });

  test('a run can ask for a dry run, but cannot turn off the dry run of the setting', async () => {
    const asked = await run({ dryRun: false }, { dryRun: true });
    assert.equal(asked.dryRun, true);
    assert.equal(issues.writes, 0);

    const refused = await run({ dryRun: true }, { dryRun: false });
    assert.equal(refused.dryRun, true);
    assert.equal(issues.writes, 0);
  });

  test('reads 7 days when a person asks for it', async () => {
    const summary = await run({}, { lookbackHours: 7 * 24 });
    assert.equal(summary.runAttemptsRead, 6);
  });

  test('a repository that the app cannot read is a problem in the summary, and the other runs still count', async () => {
    e2e.forbidden.add('opencrvs/opencrvs-testland-infrastructure');

    const summary = await run();

    assert.equal(summary.runAttemptsRead, 4);
    assert.match(summary.problems.join('\n'), /Could not list the runs of opencrvs\/opencrvs-testland-infrastructure deploy-and-e2e\.yml: Not Found/);
    assert.equal(summary.overThreshold[0]?.flakyRuns, 3);
  });

  test('fails when it cannot list the runs of any source, so that the worker tries again later', async () => {
    e2e.forbidden.add('opencrvs/opencrvs-core');
    e2e.forbidden.add('opencrvs/opencrvs-testland-infrastructure');

    const result = await (await workflow().createRun()).start({ inputData: {} });

    assert.equal(result.status, 'failed');
    assert.equal(history.runs.length, 0);
  });

  test('counts only the runs after the merged fix of an issue, so old runs do not comment again', async () => {
    findings.rows.set(FINGERPRINT, {
      fingerprint: FINGERPRINT,
      source: FLAKY_E2E_SOURCE,
      kind: 'flaky',
      issueNumber: 14723,
      issueUrl: 'https://github.com/opencrvs/opencrvs-core/issues/14723',
      issueState: 'open',
      firstSeen: daysAgo(5),
      lastSeen: daysAgo(5),
      seenCount: 1,
    });
    issues.addIssue(14723, 'open');
    e2e.issues.set(14723, {
      number: 14723,
      url: 'https://github.com/opencrvs/opencrvs-core/issues/14723',
      state: 'open',
      closedAt: null,
      fixes: [{ number: 14724, url: 'https://github.com/opencrvs/opencrvs-core/pull/14724', mergedAt: hoursAgo(15) }],
    });

    const summary = await run({ dryRun: false });

    assert.deepEqual(
      summary.overThreshold.map(({ issueNumber, decision, note }) => ({ issueNumber, decision, note })),
      [{ issueNumber: 14723, decision: 'below-threshold-after-fix', note: '2 flaky runs since 2026-12-15, when the fix #14724 merged.' }],
    );
    assert.equal(issues.comments.length, 0);
  });
});

describe('closeTheLoop', () => {
  const fixedAt = daysAgo(CLOSE_AFTER_DAYS + 1);

  async function withHistory(flakyAfterFix: number) {
    // Only the runs of this test.
    e2e = new FakeE2EGithub();
    findings.rows.set(FINGERPRINT, {
      fingerprint: FINGERPRINT,
      source: FLAKY_E2E_SOURCE,
      kind: 'flaky',
      issueNumber: 14723,
      issueUrl: 'https://github.com/opencrvs/opencrvs-core/issues/14723',
      issueState: 'open',
      firstSeen: daysAgo(30),
      lastSeen: daysAgo(30),
      seenCount: 1,
    });
    e2e.issues.set(14723, {
      number: 14723,
      url: 'https://github.com/opencrvs/opencrvs-core/issues/14723',
      state: 'open',
      closedAt: null,
      fixes: [{ number: 14724, url: 'https://github.com/opencrvs/opencrvs-core/pull/14724', mergedAt: fixedAt }],
    });
    // The history starts before the fix, and has MIN_RUNS_AFTER_FIX runs after it.
    const runs = [daysAgo(20), ...Array.from({ length: MIN_RUNS_AFTER_FIX }, (_, index) => daysAgo(index + 1))];
    for (const [index, createdAt] of runs.entries()) {
      const flaky = index === 0 || index <= flakyAfterFix;
      e2e.addRun(CORE, { id: 300 + index, createdAt, pullRequests: [14600 + index] }, [{ shard: 1, tests: flaky ? [FLAKY] : [] }]);
    }
    return run({}, { lookbackHours: 30 * 24 });
  }

  test('closes the issue with the numbers when the test had no flaky run since the fix merged', async () => {
    await withHistory(0);

    const result = await closeTheLoop({ github: e2e, history, findings }, { now: NOW, dryRun: false });

    assert.deepEqual(result.checks, [{ issueNumber: 14723, fixPr: 14724, result: 'fixed', runs: MIN_RUNS_AFTER_FIX, flakyRuns: 0, actions: ['comment', 'close'] }]);
    assert.match(e2e.comments[0]?.body ?? '', /The fix \[#14724\]\(https:\/\/github\.com\/opencrvs\/opencrvs-core\/pull\/14724\) merged on 2026-12-01, 15 days ago\. Since then, the E2E suite ran 10 times, and this test had no flaky result\./);
    assert.deepEqual(e2e.stateChanges, [{ issueNumber: 14723, state: 'closed' }]);

    // It checks each fix one time.
    const again = await closeTheLoop({ github: e2e, history, findings }, { now: NOW, dryRun: false });
    assert.deepEqual(again.checks, []);
    assert.equal(e2e.comments.length, 1);
  });

  test('comments and keeps the issue open when the test is still flaky, and opens a closed issue again', async () => {
    await withHistory(2);
    e2e.issues.get(14723)!.state = 'closed';

    const result = await closeTheLoop({ github: e2e, history, findings }, { now: NOW, dryRun: false });

    assert.deepEqual(result.checks[0]?.actions, ['comment', 'reopen']);
    assert.equal(result.checks[0]?.result, 'still-flaky');
    assert.match(e2e.comments[0]?.body ?? '', /this test was flaky in 2 of 10 E2E runs\. The fix did not stop the problem/);
    assert.deepEqual(e2e.stateChanges, [{ issueNumber: 14723, state: 'open' }]);
  });

  test('the daily run checks the issues too, and in a dry run it changes nothing on GitHub', async () => {
    const summary = await withHistory(0);

    assert.deepEqual(summary.loopChecks, [{ issueNumber: 14723, fixPr: 14724, result: 'fixed', runs: MIN_RUNS_AFTER_FIX, flakyRuns: 0, actions: ['comment', 'close'] }]);
    assert.equal(e2e.writes, 0);
    // The real run later still checks the fix, because the dry run has its own record.
    const real = await closeTheLoop({ github: e2e, history, findings }, { now: NOW, dryRun: false });
    assert.deepEqual(real.checks[0]?.actions, ['comment', 'close']);
  });

  test('waits until the fix merged 14 days ago, and for enough runs after it', async () => {
    await withHistory(0);
    e2e.issues.get(14723)!.fixes[0]!.mergedAt = daysAgo(CLOSE_AFTER_DAYS - 1);
    assert.deepEqual((await closeTheLoop({ github: e2e, history, findings }, { now: NOW, dryRun: false })).checks, []);

    e2e.issues.get(14723)!.fixes[0]!.mergedAt = fixedAt;
    history.runs.splice(1, 2);
    const few = await closeTheLoop({ github: e2e, history, findings }, { now: NOW, dryRun: false });
    assert.equal(few.checks[0]?.result, 'too-few-runs');
    assert.equal(e2e.writes, 0);
  });
});
