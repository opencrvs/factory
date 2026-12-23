import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compareTs, createSlackClient, slackPermalink } from './slack-api.ts';

test('compareTs compares Slack ts values by time', () => {
  assert.equal(compareTs('1764576000.000100', '1764576000.000100'), 0);
  assert.equal(compareTs('1764576000.000100', '1764576000.000099'), 1);
  assert.equal(compareTs('999999999.900000', '1764576000.000000'), -1);
  assert.equal(compareTs('1764576000.1', '1764576000.000200'), 1);
});

test('slackPermalink links the message', () => {
  assert.equal(slackPermalink('C1', '1764576000.000100'), 'https://slack.com/archives/C1/p1764576000000100');
});

test('the client reads the replies after a ts, through the pages, oldest first', async () => {
  const calls: Array<{ url: string; body: URLSearchParams }> = [];
  const pages = [
    { ok: true, messages: [{ ts: '100.000000', text: 'question' }, { ts: '102.000000', user: 'U1', text: 'second' }], response_metadata: { next_cursor: 'next' } },
    { ok: true, messages: [{ ts: '101.000000', user: 'U2', text: 'first' }, { ts: '103.000000', bot_id: 'B1', text: 'bot' }] },
  ];
  const slack = createSlackClient({
    botToken: 'xoxb-test',
    fetch: async (url, init) => {
      calls.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
      return Response.json(pages.shift());
    },
  });

  const replies = await slack.replies('C1', '100.000000', '100.000000');

  assert.deepEqual(
    replies.map(reply => [reply.ts, reply.user ?? reply.botId]),
    [
      ['101.000000', 'U2'],
      ['102.000000', 'U1'],
      ['103.000000', 'B1'],
    ],
  );
  assert.equal(calls[0]!.url, 'https://slack.com/api/conversations.replies');
  assert.equal(calls[0]!.body.get('ts'), '100.000000');
  assert.equal(calls[0]!.body.get('oldest'), '100.000000');
  assert.equal(calls[1]!.body.get('cursor'), 'next');
});

test('the client reads the last reply of each thread, and keeps a user name', async () => {
  let userCalls = 0;
  const slack = createSlackClient({
    botToken: 'xoxb-test',
    fetch: async url => {
      if (String(url).endsWith('users.info')) {
        userCalls++;
        return Response.json({ ok: true, user: { name: 'riku', profile: { display_name: '', real_name: 'Riku Rouvila' } } });
      }
      return Response.json({ ok: true, messages: [{ ts: '100.0', latest_reply: '105.0' }, { ts: '101.0' }] });
    },
  });

  assert.deepEqual([...(await slack.latestReplies('C1', '100.0'))], [['100.0', '105.0']]);
  assert.equal(await slack.userName('U1'), 'Riku Rouvila');
  assert.equal(await slack.userName('U1'), 'Riku Rouvila');
  assert.equal(userCalls, 1);
});

test('the client throws the Slack error, without the token', async () => {
  const slack = createSlackClient({ botToken: 'xoxb-secret', fetch: async () => Response.json({ ok: false, error: 'missing_scope' }) });

  await assert.rejects(slack.latestReplies('C1', '1.0'), (error: Error) => /missing_scope/.test(error.message) && !/xoxb/.test(error.message));
});
