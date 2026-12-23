import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { MemoryQuestionStore } from './slack-question-store.ts';
import type { QuestionCards } from './slack-question-replies.ts';
import { createAskTeamTool, DAILY_POST_LIMIT, ITEM_COOLDOWN_MS, SlackQuestionsIntegration } from './slack-questions.ts';

const BOT_TOKEN = 'xoxb-test-token';
const CHANNEL = 'C0QUESTIONS';
const ISSUE = 'https://github.com/opencrvs/opencrvs-core/issues/123';

type SlackRequest = { url: string; authorization: string | null; body: { channel: string; text: string; unfurl_links: boolean } };

const slackOk = async () => Response.json({ ok: true, ts: '1764576000.000100' });

function setup({ publicUrl = 'https://factory.opencrvs.dev' } = {}) {
  let time = Date.UTC(2026, 11, 1);
  const requests: SlackRequest[] = [];
  let answer: () => Promise<Response> = slackOk;
  const tool = createAskTeamTool({
    botToken: BOT_TOKEN,
    channelId: CHANNEL,
    publicUrl,
    now: () => time,
    fetch: async (url, init) => {
      requests.push({
        url: String(url),
        authorization: new Headers(init?.headers).get('authorization'),
        body: JSON.parse(String(init?.body)),
      });
      return answer();
    },
  });
  const ask = (input: { issueUrl: string; questions: string[]; sessionUrl?: string }) =>
    tool.execute!(input, {} as never) as Promise<{ posted: boolean; message: string }>;
  return {
    ask,
    requests,
    wait: (ms: number) => (time += ms),
    answerWith: (next: () => Promise<Response>) => (answer = next),
  };
}

describe('ask_team_in_slack', () => {
  test('posts the questions to the channel as the Factory app', async () => {
    const slack = setup();

    const result = await slack.ask({
      issueUrl: ISSUE,
      questions: ['Should the old endpoint stay for one release?', 'Who owns the migration?'],
      sessionUrl: 'https://factory.opencrvs.dev/factories/f/workspaces/w/threads/t',
    });

    assert.equal(result.posted, true);
    assert.match(result.message, /wait/);
    assert.equal(slack.requests.length, 1);
    const [request] = slack.requests;
    assert.equal(request!.url, 'https://slack.com/api/chat.postMessage');
    assert.equal(request!.authorization, `Bearer ${BOT_TOKEN}`);
    assert.equal(request!.body.channel, CHANNEL);
    assert.equal(request!.body.unfurl_links, false);
    assert.equal(
      request!.body.text,
      [
        `*Factory has a question about <${ISSUE}|opencrvs/opencrvs-core#123>*`,
        '• Should the old endpoint stay for one release?',
        '• Who owns the migration?',
        '',
        'To talk about it with the agent, reply in this thread and mention the Factory app. When you agree, ask it to send the answer to the session that asked (<https://factory.opencrvs.dev/factories/f/workspaces/w/threads/t|Factory session>). You can also answer in a comment on the issue.',
      ].join('\n'),
    );
  });

  test('posts once in 24 hours for each issue', async () => {
    const slack = setup();

    assert.equal((await slack.ask({ issueUrl: ISSUE, questions: ['First?'] })).posted, true);
    slack.wait(ITEM_COOLDOWN_MS - 1);
    const again = await slack.ask({ issueUrl: `${ISSUE}/`, questions: ['Second?'] });
    assert.equal(again.posted, false);
    assert.match(again.message, /already posted/);
    assert.equal((await slack.ask({ issueUrl: 'https://github.com/opencrvs/opencrvs-core/pull/124', questions: ['Other card?'] })).posted, true);

    slack.wait(1);
    assert.equal((await slack.ask({ issueUrl: ISSUE, questions: ['Next day?'] })).posted, true);
    assert.equal(slack.requests.length, 3);
  });

  test(`posts at most ${DAILY_POST_LIMIT} times in 24 hours in total`, async () => {
    const slack = setup();

    for (let number = 1; number <= DAILY_POST_LIMIT; number++) {
      assert.equal((await slack.ask({ issueUrl: `https://github.com/opencrvs/opencrvs-core/issues/${number}`, questions: ['Q?'] })).posted, true);
    }
    const over = await slack.ask({ issueUrl: 'https://github.com/opencrvs/opencrvs-core/issues/999', questions: ['Q?'] });
    assert.equal(over.posted, false);
    assert.match(over.message, /already got/);
    assert.equal(slack.requests.length, DAILY_POST_LIMIT);
  });

  test('a Slack error does not use up the limit, and the message does not show the token', async () => {
    const slack = setup();
    slack.answerWith(async () => Response.json({ ok: false, error: 'not_in_channel' }));

    const failed = await slack.ask({ issueUrl: ISSUE, questions: ['Q?'] });
    assert.equal(failed.posted, false);
    assert.match(failed.message, /not_in_channel/);
    assert.doesNotMatch(failed.message, /xoxb/);

    slack.answerWith(async () => new Response('Bad gateway', { status: 502 }));
    assert.match((await slack.ask({ issueUrl: ISSUE, questions: ['Q?'] })).message, /HTTP 502/);

    slack.answerWith(slackOk);
    assert.equal((await slack.ask({ issueUrl: ISSUE, questions: ['Q?'] })).posted, true);
  });

  test('escapes the text, so the agent cannot notify the channel or add links', async () => {
    const slack = setup();

    await slack.ask({ issueUrl: ISSUE, questions: ['<!channel> see <https://evil.example|this> & that'] });

    assert.match(slack.requests[0]!.body.text, /• &lt;!channel&gt; see &lt;https:\/\/evil\.example\|this&gt; &amp; that/);
  });

  test('does not mention the bot in its own post', async () => {
    const slack = setup();

    await slack.ask({ issueUrl: ISSUE, questions: ['Q?'] });

    assert.doesNotMatch(slack.requests[0]!.body.text, /<@/);
  });

  test('leaves out a session link that does not point to this Factory', async () => {
    const slack = setup();

    await slack.ask({ issueUrl: ISSUE, questions: ['Q?'], sessionUrl: 'https://evil.example/factories/f' });

    assert.doesNotMatch(slack.requests[0]!.body.text, /evil|Factory session/);
  });

  test('says "pull request" for a pull request link', async () => {
    const slack = setup();

    await slack.ask({ issueUrl: 'https://github.com/opencrvs/opencrvs-core/pull/5', questions: ['Q?'] });

    assert.match(slack.requests[0]!.body.text, /answer in a comment on the pull request/);
  });

  test('does not post for a link that is not a GitHub issue or pull request', async () => {
    const slack = setup();

    const result = await slack.ask({ issueUrl: 'https://example.com/issues/1', questions: ['Q?'] });

    assert.notEqual(result.posted, true);
    assert.equal(slack.requests.length, 0);
  });
});

describe('ask_team_in_slack with a questions table', () => {
  const address = { orgId: 'org', factoryProjectId: 'project', sessionId: 'session-1', threadId: 'thread-1', resourceId: 'project' };
  const cards: QuestionCards = {
    findActiveRunBindingForSession: async () => ({ workItemId: 'card-1' }),
    get: async ({ id }) => ({ id, orgId: 'org', factoryProjectId: 'project', board: 'hotfix', stages: ['planning'], revision: 3 }),
    commitRuleEvaluation: async () => ({ status: 'committed' }),
  };

  function setupWithStore(options: { cards?: QuestionCards; sessionKnown?: boolean } = {}) {
    const store = new MemoryQuestionStore();
    const bodies: Array<{ text: string }> = [];
    const tool = createAskTeamTool({
      botToken: BOT_TOKEN,
      channelId: CHANNEL,
      publicUrl: 'https://factory.opencrvs.dev',
      store,
      cards: () => options.cards ?? cards,
      sessionAddress: () => (options.sessionKnown === false ? null : address),
      now: () => Date.UTC(2026, 11, 1),
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return slackOk();
      },
    });
    const ask = () => tool.execute!({ issueUrl: ISSUE, questions: ['Close it?'] }, {} as never) as Promise<{ posted: boolean; message: string }>;
    return { store, bodies, ask };
  }

  test('records the question, the session and the phase of its card', async () => {
    const { store, bodies, ask } = setupWithStore();

    const result = await ask();

    assert.equal(result.posted, true);
    assert.match(result.message, /come to this session as a notification/);
    assert.match(bodies[0]!.text, /Answer in this thread\. The agent that asked reads the replies within a few minutes/);
    assert.doesNotMatch(bodies[0]!.text, /mention the Factory app/);
    const [row] = await store.open();
    assert.equal(row!.ts, '1764576000.000100');
    assert.equal(row!.channel, CHANNEL);
    assert.equal(row!.sessionId, 'session-1');
    assert.equal(row!.threadId, 'thread-1');
    assert.equal(row!.item, 'opencrvs/opencrvs-core#123');
    assert.equal(row!.workItemId, 'card-1');
    assert.equal(row!.askedPhase, 'planning');
  });

  test('records a session with no card', async () => {
    const { store, ask } = setupWithStore({ cards: { ...cards, findActiveRunBindingForSession: async () => null } });

    await ask();

    const [row] = await store.open();
    assert.equal(row!.workItemId, null);
    assert.equal(row!.askedPhase, null);
  });

  test('keeps the mention text when it does not know the session', async () => {
    const { store, bodies, ask } = setupWithStore({ sessionKnown: false });

    const result = await ask();

    assert.equal(result.posted, true);
    assert.match(bodies[0]!.text, /mention the Factory app/);
    assert.deepEqual(await store.open(), []);
  });

  test('tells the agent when the question is posted but not recorded', async () => {
    const { store, ask } = setupWithStore();
    store.add = async () => {
      throw new Error('database down');
    };

    const result = await ask();

    assert.equal(result.posted, true);
    assert.doesNotMatch(result.message, /notification within/);
  });
});

test('with a questions table, the integration also gives the reply tools', async () => {
  const integration = new SlackQuestionsIntegration({
    botToken: BOT_TOKEN,
    channelId: CHANNEL,
    store: new MemoryQuestionStore(),
    cards: () => ({}) as QuestionCards,
    resume: { from: 'needs-person', to: { hotfix: ['planning'] } },
  });

  assert.deepEqual(Object.keys(await integration.agentTools()), ['ask_team_in_slack', 'reply_in_slack_thread', 'continue_after_team_answer']);
  assert.equal(integration.diagnostics().readsReplies, true);
  assert.deepEqual(integration.workers({} as never), []);
});

test('the integration gives every session the tool', async () => {
  const integration = new SlackQuestionsIntegration({ botToken: BOT_TOKEN, channelId: CHANNEL });

  assert.equal(integration.id, 'slack-questions');
  assert.deepEqual(integration.routes(), []);
  assert.deepEqual(Object.keys(await integration.agentTools()), ['ask_team_in_slack']);
  assert.doesNotMatch(JSON.stringify(integration.diagnostics()), /xoxb/);
});
