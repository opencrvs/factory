import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import pg from 'pg';

import { fileFinding } from './file-finding.ts';
import { PgFindingStore } from './store.ts';
import { FakeGithub, flakyFinding } from './test-support.ts';

const databaseUrl = process.env.FINDINGS_TEST_DATABASE_URL;

describe(
  'PgFindingStore',
  {
    skip: databaseUrl
      ? false
      : 'set FINDINGS_TEST_DATABASE_URL to run it. After `npm run db:up`, use postgres://factory:factory@localhost:54330/factory.',
  },
  () => {
    // Each run gets its own schema, so that the tests do not touch the tables of a running factory.
    const schema = `findings_test_${randomBytes(4).toString('hex')}`;
    let pool: pg.Pool;
    let store: PgFindingStore;
    const now = new Date();

    before(async () => {
      const admin = new pg.Client({ connectionString: databaseUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      await admin.end();
      pool = new pg.Pool({ connectionString: databaseUrl, max: 10, options: `-c search_path=${schema}` });
      store = new PgFindingStore({ pool });
      await store.migrate();
    });

    after(async () => {
      await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool?.end();
    });

    test('migrate can run again', async () => {
      await store.migrate();
    });

    test('records the issue, the count and each action', async () => {
      const github = new FakeGithub();
      const finding = flakyFinding({ fingerprint: 'records.spec.ts › a test' });

      const created = await fileFinding({ store, github, now: () => now }, finding);
      await fileFinding({ store, github, now: () => now }, finding);

      const { rows } = await pool.query('SELECT * FROM opencrvs_findings WHERE fingerprint = $1', [finding.fingerprint]);
      assert.deepEqual(
        { ...rows[0], first_seen: undefined, last_seen: undefined },
        {
          fingerprint: finding.fingerprint,
          source: 'flaky-e2e',
          kind: 'flaky',
          issue_number: created.issueNumber,
          issue_url: created.issueUrl,
          issue_state: 'open',
          first_seen: undefined,
          last_seen: undefined,
          seen_count: 2,
        },
      );
      const actions = await pool.query('SELECT action, dry_run, issue_number FROM opencrvs_finding_actions WHERE fingerprint = $1 ORDER BY id', [
        finding.fingerprint,
      ]);
      assert.deepEqual(actions.rows, [
        { action: 'created', dry_run: false, issue_number: created.issueNumber },
        { action: 'commented', dry_run: false, issue_number: created.issueNumber },
      ]);
    });

    test('two calls at the same time for one fingerprint file one issue and one comment', async () => {
      const github = new FakeGithub();
      github.createDelayMs = 100;
      const finding = flakyFinding({ fingerprint: 'same-time.spec.ts › a test' });

      const results = await Promise.all([1, 2].map(() => fileFinding({ store, github, now: () => now }, finding)));

      assert.deepEqual(results.map(({ action }) => action).sort(), ['commented', 'created']);
      assert.equal(github.issues.size, 1);
    });

    test('two calls at the same time for a fingerprint with a closed issue file one regression and one comment', async () => {
      const github = new FakeGithub();
      const finding = flakyFinding({ fingerprint: 'closed-same-time.spec.ts › a test' });
      const { issueNumber } = await fileFinding({ store, github, now: () => now }, finding);
      github.issues.get(issueNumber!)!.state = 'closed';
      github.createDelayMs = 100;

      const results = await Promise.all([1, 2].map(() => fileFinding({ store, github, dailyLimit: 10, now: () => now }, finding)));

      assert.deepEqual(results.map(({ action }) => action).sort(), ['commented', 'regression']);
      assert.equal(github.issues.size, 2);
    });

    test('calls at the same time for one source cannot pass the daily limit', async () => {
      const github = new FakeGithub();
      github.createDelayMs = 20;

      const results = await Promise.all(
        Array.from({ length: 7 }, (_, index) =>
          fileFinding({ store, github, dailyLimit: 5, now: () => now }, flakyFinding({ source: 'limit-test', fingerprint: `limit-${index}.spec.ts › a test` })),
        ),
      );

      assert.deepEqual(
        results.map(({ action }) => action).sort(),
        ['created', 'created', 'created', 'created', 'created', 'limited', 'limited'],
      );
      assert.equal(github.issues.size, 5);
    });

    test('gives the source of each issue that fileFinding filed', async () => {
      // Its own issue numbers, so that the rows of the other tests do not match.
      const github = new FakeGithub(50_000);
      const created = await fileFinding({ store, github, now: () => now }, flakyFinding({ source: 'sources-test', fingerprint: 'sources.spec.ts › a test' }));

      const sources = await store.sourcesOfIssues([created.issueNumber!, 999_999]);

      assert.deepEqual([...sources], [[created.issueNumber, 'sources-test']]);
      assert.deepEqual([...(await store.sourcesOfIssues([]))], []);
    });

    test('gives the issues that fileFinding filed for a source, without the dry runs', async () => {
      const github = new FakeGithub(60_000);
      const created = await fileFinding({ store, github, now: () => now }, flakyFinding({ source: 'filed-test', fingerprint: 'filed.spec.ts › a test' }));
      await fileFinding({ store, github, now: () => now }, flakyFinding({ source: 'filed-test', fingerprint: 'filed.spec.ts › a dry run', dryRun: true }));

      assert.deepEqual(await store.filedIssues('filed-test'), [{ fingerprint: 'filed.spec.ts › a test', issueNumber: created.issueNumber }]);
      assert.deepEqual(await store.filedIssues('no-such-source'), []);
    });

    test('writes nothing when the work fails', async () => {
      const fingerprint = 'fails.spec.ts › a test';

      await assert.rejects(
        store.claim({ fingerprint, source: 'flaky-e2e', kind: 'flaky' }, async claimed => {
          await claimed.record({ action: 'created', dryRun: false, issue: { number: 1, url: 'https://example.com/1', state: 'open' } });
          throw new Error('GitHub is down');
        }),
        /GitHub is down/,
      );

      const { rows } = await pool.query('SELECT count(*)::int AS count FROM opencrvs_findings WHERE fingerprint = $1', [fingerprint]);
      assert.equal(rows[0].count, 0);
    });
  },
);
