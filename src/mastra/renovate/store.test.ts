import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import pg from 'pg';

import { PgPrescreenStore } from './store.ts';
import { COMMIT_A, COMMIT_B } from './test-support.ts';

const databaseUrl = process.env.FINDINGS_TEST_DATABASE_URL;

describe('PgPrescreenStore', { skip: databaseUrl ? false : 'set FINDINGS_TEST_DATABASE_URL to run it (see AGENTS.md).' }, () => {
  // Each run gets its own schema, so that the tests do not touch the tables of a running factory.
  const schema = `renovate_test_${randomBytes(4).toString('hex')}`;
  let pool: pg.Pool;
  let store: PgPrescreenStore;

  before(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 2, options: `-c search_path=${schema}` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    store = new PgPrescreenStore({ pool });
    await store.migrate();
    await store.migrate();
  });

  after(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  test('saves a verdict only for the commit of the facts', async () => {
    assert.equal(await store.find(1), null);
    assert.equal(await store.saveVerdict(1, COMMIT_A, 'close', 'No facts yet.'), false);
    await store.start(1, COMMIT_A);
    assert.equal(await store.saveVerdict(1, COMMIT_B, 'close', 'Another commit.'), false);
    assert.equal(await store.saveVerdict(1, COMMIT_A, 'close', 'Not affected.'), true);
    const saved = await store.find(1);
    assert.deepEqual([saved?.headSha, saved?.verdict, saved?.reason], [COMMIT_A, 'close', 'Not affected.']);
    assert.ok(saved?.verdictAt instanceof Date);
  });

  test('start removes the earlier verdict', async () => {
    await store.start(2, COMMIT_A);
    await store.saveVerdict(2, COMMIT_A, 'merge-now', 'Affected.');
    await store.start(2, COMMIT_B);
    assert.deepEqual(await store.find(2), { headSha: COMMIT_B, verdict: null, reason: null, verdictAt: null, mergeAskedAt: null });
  });

  test('records the Slack message only for the commit, and start removes it', async () => {
    await store.start(3, COMMIT_A);
    await store.markMergeAsked(3, COMMIT_B);
    assert.equal((await store.find(3))?.mergeAskedAt, null);
    await store.markMergeAsked(3, COMMIT_A);
    assert.ok((await store.find(3))?.mergeAskedAt instanceof Date);
    await store.start(3, COMMIT_A);
    assert.equal((await store.find(3))?.mergeAskedAt, null);
  });
});
