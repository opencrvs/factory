import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import pg from 'pg';

import { PgQuestionStore } from './slack-question-store.ts';

const databaseUrl = process.env.FINDINGS_TEST_DATABASE_URL;

describe(
  'PgQuestionStore',
  {
    skip: databaseUrl
      ? false
      : 'set FINDINGS_TEST_DATABASE_URL to run it. After `npm run db:up`, use postgres://factory:factory@localhost:54330/factory.',
  },
  () => {
    // Each run gets its own schema, so that the tests do not touch the tables of a running factory.
    const schema = `slack_questions_test_${randomBytes(4).toString('hex')}`;
    let pool: pg.Pool;
    let store: PgQuestionStore;

    before(async () => {
      const admin = new pg.Client({ connectionString: databaseUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      await admin.end();
      pool = new pg.Pool({ connectionString: databaseUrl, max: 2, options: `-c search_path=${schema}` });
      store = new PgQuestionStore({ pool });
      await store.migrate();
    });

    after(async () => {
      await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool?.end();
    });

    const question = (ts: string, postedAt: Date) => ({
      channel: 'C1',
      ts,
      orgId: 'org',
      factoryProjectId: 'project',
      sessionId: 'session-1',
      threadId: 'thread-1',
      resourceId: 'project',
      issueUrl: 'https://github.com/opencrvs/security/issues/123',
      item: 'opencrvs/security#123',
      workItemId: 'card-1',
      askedPhase: 'planning',
      postedAt,
    });

    test('keeps the questions, the replies read and the replies of the agent', async () => {
      await store.migrate();
      await store.add(question('100.000001', new Date('2026-12-01T08:00:00Z')));
      await store.add(question('200.000001', new Date('2026-12-02T08:00:00Z')));
      // A second add of the same post changes nothing.
      await store.add({ ...question('100.000001', new Date('2026-12-03T08:00:00Z')), askedPhase: 'execute' });

      const open = await store.open();
      assert.deepEqual(open.map(row => [row.ts, row.lastReplyTs, row.askedPhase]), [
        ['100.000001', '100.000001', 'planning'],
        ['200.000001', '200.000001', 'planning'],
      ]);

      await store.recordRead({ channel: 'C1', ts: '200.000001' }, '201.000001', 2);
      await store.recordAgentReply({ channel: 'C1', ts: '200.000001' });
      const latest = await store.latestForSession('session-1');
      assert.equal(latest?.ts, '200.000001');
      assert.equal(latest?.lastReplyTs, '201.000001');
      assert.equal(latest?.repliesDelivered, 2);
      assert.equal(latest?.agentReplies, 1);

      await store.close({ channel: 'C1', ts: '200.000001' });
      assert.equal((await store.latestForSession('session-1'))?.ts, '100.000001');
      assert.deepEqual((await store.open()).map(row => row.ts), ['100.000001']);
      assert.equal(await store.latestForSession('other'), null);
    });
  },
);
