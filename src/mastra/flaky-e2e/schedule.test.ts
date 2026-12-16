import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createDailyTick, isRunDue, MAX_ATTEMPTS_PER_DAY, type DailyRunResult } from './schedule.ts';
import { parseFlakyE2ESettings } from './settings.ts';
import type { ScheduleState } from './store.ts';
import { MemoryFlakyE2EStore } from './test-support.ts';

const NEVER: ScheduleState = { lastSuccessDay: null, attemptsDay: null, attempts: 0, lastAttemptAt: null };
const at = (iso: string) => new Date(iso);

describe('isRunDue', () => {
  test('is due from the run hour, when the input did not run with success today', () => {
    assert.equal(isRunDue(NEVER, at('2026-12-16T03:59:00Z'), 4), false);
    assert.equal(isRunDue(NEVER, at('2026-12-16T04:00:00Z'), 4), true);
    assert.equal(isRunDue({ ...NEVER, lastSuccessDay: '2026-12-15' }, at('2026-12-16T23:00:00Z'), 4), true);
  });

  test('is never due again on a day with a successful run', () => {
    assert.equal(isRunDue({ ...NEVER, lastSuccessDay: '2026-12-16', attemptsDay: '2026-12-16', attempts: 1 }, at('2026-12-16T23:59:00Z'), 4), false);
  });

  test('tries a failed run again after an hour, at most three times on one day', () => {
    const failed = { ...NEVER, lastSuccessDay: '2026-12-15', attemptsDay: '2026-12-16', attempts: 1, lastAttemptAt: at('2026-12-16T04:00:00Z') };

    assert.equal(isRunDue(failed, at('2026-12-16T04:30:00Z'), 4), false);
    assert.equal(isRunDue(failed, at('2026-12-16T05:00:00Z'), 4), true);
    assert.equal(isRunDue({ ...failed, attempts: MAX_ATTEMPTS_PER_DAY }, at('2026-12-16T12:00:00Z'), 4), false);
    // The attempts of yesterday do not count today.
    assert.equal(isRunDue({ ...failed, attempts: MAX_ATTEMPTS_PER_DAY }, at('2026-12-17T04:00:00Z'), 4), true);
  });
});

describe('the daily tick', () => {
  function setup(results: DailyRunResult[] = []) {
    let time = at('2026-12-16T02:00:00Z');
    const store = new MemoryFlakyE2EStore(() => time);
    const runs: string[] = [];
    const tick = (off: string[] = []) =>
      createDailyTick({
        input: 'flaky-e2e',
        run: async () => {
          runs.push(time.toISOString());
          return results.shift() ?? { ok: true, summary: { runs: runs.length } };
        },
        schedule: store,
        runHourUtc: 4,
        off: new Set(off),
        now: () => time,
      });
    return { store, runs, tick, setTime: (iso: string) => (time = at(iso)) };
  }

  test('runs once a day, also after a restart', async () => {
    const { store, runs, tick, setTime } = setup();
    const first = tick();

    assert.equal(await first(), 'not-due');
    setTime('2026-12-16T04:10:00Z');
    assert.equal(await first(), 'success');
    assert.equal(await first(), 'not-due');
    // A restart makes a new worker with the same database.
    setTime('2026-12-16T09:00:00Z');
    assert.equal(await tick()(), 'not-due');
    assert.equal((await store.schedule('flaky-e2e')).lastSuccessDay, '2026-12-16');

    setTime('2026-12-17T04:00:00Z');
    assert.equal(await tick()(), 'success');
    assert.deepEqual(runs, ['2026-12-16T04:10:00.000Z', '2026-12-17T04:00:00.000Z']);
  });

  test('after a restart, runs at once when the run of today is missing', async () => {
    const { runs, tick, setTime } = setup();
    setTime('2026-12-16T15:00:00Z');

    assert.equal(await tick()(), 'success');
    assert.deepEqual(runs, ['2026-12-16T15:00:00.000Z']);
  });

  test('tries a failed run again after an hour, and records only the success', async () => {
    const { store, runs, tick, setTime } = setup([{ ok: false, error: 'GitHub is down' }]);
    setTime('2026-12-16T04:00:00Z');

    assert.equal(await tick()(), 'failed');
    assert.equal((await store.schedule('flaky-e2e')).lastSuccessDay, null);
    setTime('2026-12-16T04:30:00Z');
    assert.equal(await tick()(), 'not-due');
    setTime('2026-12-16T05:01:00Z');
    assert.equal(await tick()(), 'success');
    assert.equal(runs.length, 2);
  });

  test('a second process cannot start the same run, and an input that is off does not run', async () => {
    const { store, runs, tick, setTime } = setup();
    setTime('2026-12-16T04:00:00Z');
    const seen = await store.schedule('flaky-e2e');
    // The other process claims the run between the read and the claim of this one.
    assert.equal(await store.claimAttempt('flaky-e2e', '2026-12-16', seen), true);
    assert.equal(await store.claimAttempt('flaky-e2e', '2026-12-16', seen), false);

    assert.equal(await tick(['flaky-e2e'])(), 'off');
    assert.equal(await tick(['all'])(), 'off');
    assert.deepEqual(runs, []);
  });
});

describe('parseFlakyE2ESettings', () => {
  test('starts in dry run, and only "false" turns the dry run off', () => {
    assert.deepEqual(parseFlakyE2ESettings({}), { dryRun: true, runHourUtc: 4, threshold: 3, windowDays: 7 });
    assert.equal(parseFlakyE2ESettings({ FLAKY_E2E_DRY_RUN: 'false' }).dryRun, false);
    assert.equal(parseFlakyE2ESettings({ FLAKY_E2E_DRY_RUN: 'TRUE' }).dryRun, true);
    assert.throws(() => parseFlakyE2ESettings({ FLAKY_E2E_DRY_RUN: 'no' }), /must be true or false/);
  });

  test('reads the run hour, the threshold and the window', () => {
    assert.deepEqual(parseFlakyE2ESettings({ FLAKY_E2E_RUN_HOUR: '0', FLAKY_E2E_THRESHOLD: '5', FLAKY_E2E_WINDOW_DAYS: '14' }), {
      dryRun: true,
      runHourUtc: 0,
      threshold: 5,
      windowDays: 14,
    });
    assert.throws(() => parseFlakyE2ESettings({ FLAKY_E2E_RUN_HOUR: '24' }), /from 0 to 23/);
    assert.throws(() => parseFlakyE2ESettings({ FLAKY_E2E_THRESHOLD: '0' }), /FLAKY_E2E_THRESHOLD/);
  });
});
