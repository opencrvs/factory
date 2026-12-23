import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { SweepEvaluation } from './hotfix/sweep.ts';
import type { SlackClient, SlackMessage } from './slack-api.ts';
import {
  createContinueTool,
  createReplyTool,
  MAX_AGENT_REPLIES,
  QUESTION_MAX_AGE_MS,
  readQuestionReplies,
  type QuestionCards,
  type ReplyNotification,
  type SessionAddress,
} from './slack-question-replies.ts';
import { MemoryQuestionStore, type NewQuestionThread } from './slack-question-store.ts';

const CHANNEL = 'C0QUESTIONS';
const QUESTION_TS = '1764576000.000100';
const NOW = 1764576000_000 + 60 * 60 * 1000;

const ADDRESS: SessionAddress = { orgId: 'org', factoryProjectId: 'project', sessionId: 'session-1', threadId: 'thread-1', resourceId: 'project' };

function question(overrides: Partial<NewQuestionThread> = {}): NewQuestionThread {
  return {
    channel: CHANNEL,
    ts: QUESTION_TS,
    orgId: ADDRESS.orgId,
    factoryProjectId: ADDRESS.factoryProjectId,
    sessionId: ADDRESS.sessionId,
    threadId: ADDRESS.threadId,
    resourceId: ADDRESS.resourceId,
    issueUrl: 'https://github.com/opencrvs/security/issues/123',
    item: 'opencrvs/security#123',
    workItemId: 'card-1',
    askedPhase: 'planning',
    postedAt: new Date(NOW - 60_000),
    ...overrides,
  };
}

class FakeSlack implements SlackClient {
  readonly threads = new Map<string, SlackMessage[]>();
  readonly posts: Array<{ channel: string; text: string; threadTs?: string }> = [];
  readonly replyReads: string[] = [];
  readonly names: Record<string, string> = { U1: 'Riku', U2: 'Pyry' };
  fail = false;

  reply(threadTs: string, message: SlackMessage) {
    this.threads.set(threadTs, [...(this.threads.get(threadTs) ?? []), message]);
  }

  async postMessage(input: { channel: string; text: string; threadTs?: string }) {
    if (this.fail) throw new Error('Slack answered not_in_channel');
    this.posts.push(input);
    return { ts: '1764580000.000001' };
  }

  async latestReplies() {
    const latest = new Map<string, string>();
    for (const [ts, messages] of this.threads) latest.set(ts, messages[messages.length - 1]!.ts);
    return latest;
  }

  async replies(_channel: string, threadTs: string, after: string) {
    this.replyReads.push(threadTs);
    return (this.threads.get(threadTs) ?? []).filter(message => message.ts > after);
  }

  async userName(userId: string) {
    return this.names[userId] ?? null;
  }
}

function setupReader(result: { delivered: string; reason?: string } = { delivered: 'woken' }) {
  const store = new MemoryQuestionStore();
  const slack = new FakeSlack();
  const deliveries: Array<{ target: { sessionId: string; threadId: string }; notification: ReplyNotification }> = [];
  let answer = result;
  const run = () =>
    readQuestionReplies({
      store,
      slack,
      now: () => NOW,
      deliver: async (target, notification) => {
        deliveries.push({ target, notification });
        return answer;
      },
    });
  return { store, slack, deliveries, run, answerWith: (next: { delivered: string; reason?: string }) => (answer = next) };
}

describe('readQuestionReplies', () => {
  test('sends the new replies of people to the session that asked', async () => {
    const reader = setupReader();
    await reader.store.add(question());
    reader.slack.reply(QUESTION_TS, { ts: '1764576100.000001', user: 'U1', text: 'Close it. <@U2> can fix the version.' });
    reader.slack.reply(QUESTION_TS, { ts: '1764576200.000001', user: 'U3', subtype: 'channel_join', text: 'joined' });
    reader.slack.reply(QUESTION_TS, { ts: '1764576300.000001', botId: 'B1', text: 'A Factory session answer' });

    const done = await reader.run();

    assert.equal(reader.deliveries.length, 1);
    const [{ target, notification }] = reader.deliveries as [(typeof reader.deliveries)[number]];
    assert.deepEqual(target, { sessionId: 'session-1', threadId: 'thread-1' });
    assert.equal(notification.priority, 'high');
    assert.equal(notification.summary, '1 reply in Slack about opencrvs/security#123');
    assert.match(notification.payload.message, /Riku \(2025-12-01 08:01 UTC\): Close it\. @Pyry can fix the version\./);
    assert.match(notification.payload.message, /https:\/\/slack\.com\/archives\/C0QUESTIONS\/p1764576000000100/);
    assert.match(notification.payload.message, /continue_after_team_answer/);
    assert.doesNotMatch(notification.payload.message, /joined|Factory session answer/);
    assert.match(done[0]!, /sent 1 replies/);

    const [row] = await reader.store.open();
    assert.equal(row!.lastReplyTs, '1764576300.000001');
    assert.equal(row!.repliesDelivered, 1);

    // Nothing new: no delivery, and the thread is not read again.
    reader.slack.replyReads.length = 0;
    await reader.run();
    assert.equal(reader.deliveries.length, 1);
    assert.deepEqual(reader.slack.replyReads, []);
  });

  test('replies of bots only move the mark, and send nothing', async () => {
    const reader = setupReader();
    await reader.store.add(question());
    reader.slack.reply(QUESTION_TS, { ts: '1764576300.000001', botId: 'B1', text: 'The agent answered' });

    await reader.run();

    assert.equal(reader.deliveries.length, 0);
    assert.equal((await reader.store.open())[0]!.lastReplyTs, '1764576300.000001');
  });

  test('tries again when the session cannot take the replies now', async () => {
    const reader = setupReader({ delivered: 'skipped', reason: 'offline' });
    await reader.store.add(question());
    reader.slack.reply(QUESTION_TS, { ts: '1764576100.000001', user: 'U1', text: 'Close it.' });

    await reader.run();
    assert.equal((await reader.store.open())[0]!.lastReplyTs, QUESTION_TS);

    reader.answerWith({ delivered: 'mid-run' });
    await reader.run();
    assert.equal(reader.deliveries.length, 2);
    assert.equal((await reader.store.open())[0]!.repliesDelivered, 1);
  });

  test('closes the question when the session is gone', async () => {
    const reader = setupReader({ delivered: 'skipped', reason: 'session-not-found' });
    await reader.store.add(question());
    reader.slack.reply(QUESTION_TS, { ts: '1764576100.000001', user: 'U1', text: 'Close it.' });

    await reader.run();

    assert.deepEqual(await reader.store.open(), []);
  });

  test(`stops reading a thread ${QUESTION_MAX_AGE_MS / 86_400_000} days after the question`, async () => {
    const reader = setupReader();
    await reader.store.add(question({ postedAt: new Date(NOW - QUESTION_MAX_AGE_MS - 1) }));
    reader.slack.reply(QUESTION_TS, { ts: '1764576100.000001', user: 'U1', text: 'Late answer' });

    await reader.run();

    assert.equal(reader.deliveries.length, 0);
    assert.deepEqual(await reader.store.open(), []);
  });
});

describe('reply_in_slack_thread', () => {
  function setupReply(address: SessionAddress | null = ADDRESS) {
    const store = new MemoryQuestionStore();
    const slack = new FakeSlack();
    const tool = createReplyTool({ store, slack, sessionAddress: () => address });
    const reply = (text: string) => tool.execute!({ text }, {} as never) as Promise<{ posted: boolean; message: string }>;
    return { store, slack, reply };
  }

  test('posts in the thread of the question of the session, escaped', async () => {
    const { store, slack, reply } = setupReply();
    await store.add(question());

    const result = await reply('Thanks. <!channel> I will close it.');

    assert.equal(result.posted, true);
    assert.deepEqual(slack.posts, [{ channel: CHANNEL, threadTs: QUESTION_TS, text: 'Thanks. &lt;!channel&gt; I will close it.' }]);
    assert.equal((await store.open())[0]!.agentReplies, 1);
  });

  test(`posts at most ${MAX_AGENT_REPLIES} replies for one question`, async () => {
    const { store, slack, reply } = setupReply();
    await store.add(question());
    for (let count = 0; count < MAX_AGENT_REPLIES; count++) assert.equal((await reply('More')).posted, true);

    const over = await reply('One more');

    assert.equal(over.posted, false);
    assert.equal(slack.posts.length, MAX_AGENT_REPLIES);
  });

  test('does not post for a session with no open question', async () => {
    const { store, slack, reply } = setupReply();
    await store.add(question({ sessionId: 'other-session' }));

    assert.equal((await reply('Hello')).posted, false);
    assert.equal(slack.posts.length, 0);
  });
});

describe('continue_after_team_answer', () => {
  function setupContinue(card: { board: string; stage: string }, commitStatus = 'committed') {
    const store = new MemoryQuestionStore();
    const commits: SweepEvaluation[] = [];
    const cards: QuestionCards = {
      findActiveRunBindingForSession: async () => null,
      get: async ({ id }) =>
        id === 'card-1' ? { id, orgId: 'org', factoryProjectId: 'project', board: card.board, stages: [card.stage], revision: 7 } : null,
      commitRuleEvaluation: async input => {
        commits.push(input);
        return { status: commitStatus };
      },
    };
    const tool = createContinueTool({
      store,
      cards: () => cards,
      resume: { from: 'needs-person', to: { hotfix: ['check', 'planning', 'execute'] } },
      sessionAddress: () => ADDRESS,
      now: () => new Date(NOW),
    });
    const go = (answer: string) => tool.execute!({ answer }, {} as never) as Promise<{ moved: boolean; message: string }>;
    return { store, commits, go };
  }

  async function answered(store: MemoryQuestionStore, overrides: Partial<NewQuestionThread> = {}) {
    await store.add(question(overrides));
    await store.recordRead({ channel: CHANNEL, ts: QUESTION_TS }, '1764576100.000001', 1);
  }

  test('moves the card from Needs a person back to the phase that asked', async () => {
    const { store, commits, go } = setupContinue({ board: 'hotfix', stage: 'needs-person' });
    await answered(store);

    const result = await go('Riku: ship #136 as a hotfix now.');

    assert.equal(result.moved, true);
    assert.equal(commits.length, 1);
    const [commit] = commits as [SweepEvaluation];
    assert.equal(commit.workItemId, 'card-1');
    assert.equal(commit.expectedRevision, 7);
    assert.deepEqual(commit.actor, { type: 'system', id: 'slack-questions' });
    assert.deepEqual(commit.decisions, [
      {
        type: 'transition',
        idempotencyKey: 'slack-questions:card-1:7:planning',
        board: 'hotfix',
        stage: 'planning',
        message: { text: 'The team answered the question in Slack (https://slack.com/archives/C0QUESTIONS/p1764576000000100): Riku: ship #136 as a hotfix now.' },
      },
    ]);
  });

  test('does not move the card before a person replied', async () => {
    const { store, commits, go } = setupContinue({ board: 'hotfix', stage: 'needs-person' });
    await store.add(question());

    const result = await go('Nobody said anything');

    assert.equal(result.moved, false);
    assert.match(result.message, /No person has replied/);
    assert.equal(commits.length, 0);
  });

  test('tells the agent to go on when the card is still in the phase that asked', async () => {
    const { store, commits, go } = setupContinue({ board: 'hotfix', stage: 'planning' });
    await answered(store);

    const result = await go('Close it');

    assert.equal(result.moved, false);
    assert.match(result.message, /still in planning/);
    assert.equal(commits.length, 0);
  });

  test('does not move the card to a phase that only a person starts', async () => {
    const { store, commits, go } = setupContinue({ board: 'hotfix', stage: 'needs-person' });
    await answered(store, { askedPhase: 'release' });

    const result = await go('Release it');

    assert.equal(result.moved, false);
    assert.match(result.message, /only a person can move it to release/);
    assert.equal(commits.length, 0);
  });

  test('does not move a card on a board without the rule', async () => {
    const { store, commits, go } = setupContinue({ board: 'work', stage: 'needs-person' });
    await answered(store);

    assert.equal((await go('Go')).moved, false);
    assert.equal(commits.length, 0);
  });

  test('says so when Factory does not take the move', async () => {
    const { store, go } = setupContinue({ board: 'hotfix', stage: 'needs-person' }, 'stale');
    await answered(store);

    const result = await go('Go');

    assert.equal(result.moved, false);
    assert.match(result.message, /stale/);
  });
});
