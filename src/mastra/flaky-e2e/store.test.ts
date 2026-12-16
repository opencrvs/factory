import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import pg from 'pg';

import { PgFlakyE2EStore, type StoredAttempt, type StoredRun } from './store.ts';

const databaseUrl = process.env.FINDINGS_TEST_DATABASE_URL;

const RUN: StoredRun = {
  repository: 'opencrvs/opencrvs-core',
  runId: 49625482427,
  runAttempt: 1,
  workflow: 'deploy-to-feature-environment.yml',
  event: 'pull_request',
  branch: 'fix/backup-dump-pbkdf2-iterations',
  headSha: 'abc123',
  prNumber: 14757,
  conclusion: 'success',
  mainline: false,
  url: 'https://github.com/opencrvs/opencrvs-core/actions/runs/49625482427',
  createdAt: new Date('2026-12-15T19:18:02Z'),
  artifacts: 29,
};

const ATTEMPT: StoredAttempt = {
  repository: RUN.repository,
  runId: RUN.runId,
  runAttempt: 1,
  shard: 11,
  file: 'packages/testland/e2e/testcases/offline/offline-declaration-with-document.spec.ts',
  line: 35,
  title: 'Birth declaration made offline with a supporting document syncs after reconnecting',
  fingerprint: 'packages/testland/e2e/testcases/offline/offline-declaration-with-document.spec.ts › Birth declaration made offline with a supporting document syncs after reconnecting',
  outcome: 'flaky',
  attempts: [
    { status: 'failed', durationMs: 42990, error: 'Error: expect(received).toBe(expected) // Object.is equality' },
    { status: 'passed', durationMs: 43356, error: '' },
  ],
  firstError: 'Error: expect(received).toBe(expected) // Object.is equality',
  retryCostMs: 42990,
  mainline: false,
  branch: RUN.branch,
  headSha: RUN.headSha,
  prNumber: RUN.prNumber,
  runUrl: RUN.url,
  reportUrl: 'https://github.com/opencrvs/opencrvs-core/actions/runs/49625482427/artifacts/16921088484',
  runCreatedAt: RUN.createdAt,
};

describe(
  'PgFlakyE2EStore',
  {
    skip: databaseUrl
      ? false
      : 'set FINDINGS_TEST_DATABASE_URL to run it. After `npm run db:up`, use postgres://factory:factory@localhost:54330/factory.',
  },
  () => {
    // Each run gets its own schema, so that the tests do not touch the tables of a running factory.
    const schema = `flaky_e2e_test_${randomBytes(4).toString('hex')}`;
    let pool: pg.Pool;
    let store: PgFlakyE2EStore;

    before(async () => {
      const admin = new pg.Client({ connectionString: databaseUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      await admin.end();
      pool = new pg.Pool({ connectionString: databaseUrl, max: 4, options: `-c search_path=${schema}` });
      store = new PgFlakyE2EStore({ pool });
      await store.migrate();
    });

    after(async () => {
      await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool?.end();
    });

    test('migrate can run again', async () => {
      await store.migrate();
    });

    test('a second write of the same run adds nothing, and the rows come back as they went in', async () => {
      assert.equal(await store.saveRun(RUN, [ATTEMPT]), 1);
      assert.equal(await store.saveRun(RUN, [ATTEMPT]), 0);

      assert.deepEqual(await store.readAttempts(RUN.repository, [RUN.runId, 1]), [{ runId: RUN.runId, runAttempt: 1 }]);
      assert.deepEqual(await store.readAttempts('opencrvs/opencrvs-testland-infrastructure', [RUN.runId]), []);
      assert.deepEqual(await store.runsSince(new Date('2026-12-15T00:00:00Z')), [RUN]);
      assert.deepEqual(await store.runsSince(new Date('2026-12-16T00:00:00Z')), []);
      assert.deepEqual(await store.attemptsSince(new Date('2026-12-15T00:00:00Z')), [ATTEMPT]);
      assert.deepEqual(await store.attemptsOf([ATTEMPT.fingerprint]), [ATTEMPT]);
      assert.deepEqual(await store.firstRunAt(), RUN.createdAt);
    });

    test('keeps one report for each test and mode, and one check for each fix and mode', async () => {
      const report = { fingerprint: ATTEMPT.fingerprint, dryRun: true, lastRunAt: RUN.createdAt, action: 'dry-run: created', issueNumber: null };
      await store.saveReport(report);
      await store.saveReport({ ...report, action: 'dry-run: commented', lastRunAt: new Date('2026-12-16T01:00:00Z') });

      assert.deepEqual([...(await store.lastReports([ATTEMPT.fingerprint], true)).values()], [{ ...report, action: 'dry-run: commented', lastRunAt: new Date('2026-12-16T01:00:00Z') }]);
      assert.equal((await store.lastReports([ATTEMPT.fingerprint], false)).size, 0);

      await store.saveCheck({ issueNumber: 14723, fixPr: 14724, dryRun: true, result: 'fixed' });
      await store.saveCheck({ issueNumber: 14723, fixPr: 14724, dryRun: true, result: 'still-flaky' });
      assert.deepEqual(await store.checks(true), [{ issueNumber: 14723, fixPr: 14724, dryRun: true, result: 'fixed' }]);
      assert.deepEqual(await store.checks(false), []);
    });

    test('claims a day only from the state that the caller read, and records the success', async () => {
      const seen = await store.schedule('flaky-e2e');
      assert.deepEqual(seen, { lastSuccessDay: null, attemptsDay: null, attempts: 0, lastAttemptAt: null });

      assert.equal(await store.claimAttempt('flaky-e2e', '2026-12-16', seen), true);
      assert.equal(await store.claimAttempt('flaky-e2e', '2026-12-16', seen), false, 'a second process has an old state');
      const claimed = await store.schedule('flaky-e2e');
      assert.equal(claimed.attempts, 1);
      assert.equal(claimed.attemptsDay, '2026-12-16');
      assert.ok(claimed.lastAttemptAt instanceof Date);

      assert.equal(await store.claimAttempt('flaky-e2e', '2026-12-16', claimed), true);
      assert.equal((await store.schedule('flaky-e2e')).attempts, 2);

      await store.markSuccess('flaky-e2e', '2026-12-16', { runs: 3 });
      assert.equal((await store.schedule('flaky-e2e')).lastSuccessDay, '2026-12-16');
      const { rows } = await pool.query(`SELECT last_result FROM opencrvs_input_schedule WHERE input = 'flaky-e2e'`);
      assert.deepEqual(rows[0]?.last_result, { runs: 3 });
    });
  },
);
