import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ApproverReviewIntegration,
  createApproverReviewTool,
  findApprover,
  parseGithubLogins,
  type AuditEvent,
  type Card,
  type PullRequest,
  type PullRequestRef,
} from './approver-review.ts';

const ORG = 'org_01TEST';
const PROJECT = 'project-1';
const SESSION = 'session-1';
const BRANCH = 'factory/issue-123';
const PR_URL = 'https://github.com/opencrvs/opencrvs-core/pull/77';
const WORKOS_KEY = 'sk_test_workos';
const ALICE = 'user_01ALICE';
const BOB = 'user_01BOB';

function card(overrides: Partial<Card> = {}): Card {
  return {
    id: 'card-1',
    createdAt: new Date('2026-12-01T08:00:00Z'),
    stageHistory: [
      { stage: 'intake', enteredAt: '2026-12-01T08:00:00Z', by: 'factory-rule-dispatcher' },
      { stage: 'planning', enteredAt: '2026-12-01T09:00:00Z', by: ALICE },
      { stage: 'execute', enteredAt: '2026-12-01T10:00:00Z', by: 'agent:binding-1' },
    ],
    sessions: { work: { startedBy: 'factory-project:project-1' } },
    ...overrides,
  };
}

function approval(actorId: string, occurredAt: string, cardId = 'card-1', toolName = 'submit_plan'): AuditEvent {
  return {
    actorId,
    action: 'factory.run.approved',
    targets: [{ type: 'session', id: SESSION }, { type: 'work_item', id: cardId }],
    metadata: { toolName },
    occurredAt: new Date(occurredAt),
  };
}

function setup({
  theCard = card(),
  approvals = [] as AuditEvent[],
  logins = `${ALICE}=alice-gh,${BOB}=bob-gh`,
  pullRequest = {} as Partial<PullRequest>,
  refuseReview = undefined as Error | undefined,
  identities = [] as unknown[],
  inFactorySession = true,
  isAutomated = undefined as ((workItem: { labels: string[]; author: string | null; url: string | null }) => boolean) | undefined,
} = {}) {
  const calls = { setBody: [] as string[], requestReview: [] as string[], auditPages: 0, workos: [] as Array<{ url: string; authorization: string | null }> };
  const tool = createApproverReviewTool({
    cards: () => ({
      findActiveRunBindingForSession: async input => {
        assert.deepEqual(input, { orgId: ORG, factoryProjectId: PROJECT, sessionId: SESSION });
        return { workItemId: theCard.id, branch: BRANCH };
      },
      get: async ({ id }) => (id === theCard.id ? theCard : null),
    }),
    audit: () => ({
      list: async input => {
        calls.auditPages++;
        assert.deepEqual(input.actions, ['factory.run.approved']);
        return { events: approvals };
      },
    }),
    github: {
      getPullRequest: async (ref: PullRequestRef) => {
        assert.deepEqual(ref, { owner: 'opencrvs', repo: 'opencrvs-core', number: 77 });
        return { headRepository: 'opencrvs/opencrvs-core', headBranch: BRANCH, state: 'open', body: 'Fixes #123', author: 'opencrvs-factory[bot]', ...pullRequest };
      },
      setBody: async (_ref, body) => {
        calls.setBody.push(body);
      },
      requestReview: async (_ref, login) => {
        if (refuseReview) throw refuseReview;
        calls.requestReview.push(login);
      },
      loginForAccountId: async (_ref, accountId) => (accountId === 583231 ? 'octocat' : null),
    },
    githubLogins: parseGithubLogins(logins),
    workosApiKey: WORKOS_KEY,
    sessionAddress: () => (inFactorySession ? { orgId: ORG, factoryProjectId: PROJECT, sessionId: SESSION } : null),
    ...(isAutomated ? { isAutomated } : {}),
    fetch: async (url, init) => {
      calls.workos.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') });
      return Response.json(identities);
    },
  });
  const run = (pullRequestUrl = PR_URL) =>
    tool.execute!({ pullRequestUrl }, {} as never) as Promise<{ requested: boolean; login?: string; message: string }>;
  return { run, calls };
}

describe('request_review_from_approver', () => {
  describe('a card from an automated input', () => {
    const automated = (workItem: { labels: string[]; author: string | null; url: string | null }) =>
      workItem.labels.includes('source:flaky-e2e') && workItem.author === 'opencrvs-factory[bot]';
    const workItem = { labels: ['source:flaky-e2e', 'kind:flaky'], author: 'opencrvs-factory[bot]', url: null };
    const noPerson = [
      { stage: 'intake', enteredAt: '2026-12-01T08:00:00Z', by: 'factory-rule-dispatcher' },
      { stage: 'triage', enteredAt: '2026-12-01T08:05:00Z', by: 'factory-rule-dispatcher' },
      { stage: 'execute', enteredAt: '2026-12-01T10:00:00Z', by: 'agent:binding-1' },
    ];

    test('asks nobody when no person moved it, because claude-review picks the reviewers', async () => {
      const github = setup({ theCard: card({ stageHistory: noPerson, workItem }), isAutomated: automated });

      const result = await github.run();

      assert.equal(result.requested, false);
      assert.match(result.message, /claude-review picks the reviewers/);
      assert.deepEqual(github.calls.setBody, []);
      assert.deepEqual(github.calls.requestReview, []);
    });

    test('asks the person who moved it, for example out of Needs a person', async () => {
      const stageHistory = [...noPerson, { stage: 'planning', enteredAt: '2026-12-01T11:00:00Z', by: ALICE }];
      const github = setup({ theCard: card({ stageHistory, workItem }), isAutomated: automated });

      assert.equal((await github.run()).login, 'alice-gh');
    });

    test('a card that a person filed still gets the old message', async () => {
      const github = setup({ theCard: card({ stageHistory: noPerson, workItem: { labels: ['bug'], author: 'riku', url: null } }), isAutomated: automated });

      assert.match((await github.run()).message, /No person moved this card/);
    });
  });

  test('requests a review from the last person who moved the card, and mentions them', async () => {
    const github = setup();

    const result = await github.run();

    assert.equal(result.requested, true);
    assert.equal(result.login, 'alice-gh');
    assert.deepEqual(github.calls.requestReview, ['alice-gh']);
    assert.deepEqual(github.calls.setBody, ['Fixes #123\n\nReviewer: @alice-gh, who moved the Factory card to the `planning` phase.']);
  });

  test('a plan approval after the last move decides the person', async () => {
    const github = setup({ approvals: [approval(BOB, '2026-12-01T09:30:00Z')] });

    const result = await github.run();

    assert.equal(result.login, 'bob-gh');
    assert.match(github.calls.setBody[0]!, /Reviewer: @bob-gh, who approved the plan in Factory\.$/);
  });

  test('a later move by a person decides over an earlier approval', async () => {
    const theCard = card();
    theCard.stageHistory.push({ stage: 'execute', enteredAt: '2026-12-01T11:00:00Z', by: ALICE });
    const github = setup({ theCard, approvals: [approval(BOB, '2026-12-01T09:30:00Z')] });

    assert.equal((await github.run()).login, 'alice-gh');
  });

  test('does not mention a person twice', async () => {
    const github = setup({ pullRequest: { body: 'Fixes #123\n\nReviewer: @Alice-GH' } });

    const result = await github.run();

    assert.equal(result.requested, true);
    assert.deepEqual(github.calls.setBody, []);
    assert.deepEqual(github.calls.requestReview, ['alice-gh']);
  });

  test('finds the GitHub account of a person who signs in with GitHub', async () => {
    const github = setup({ logins: '', identities: [{ idp_id: '583231', type: 'OAuth', provider: 'GitHubOAuth' }] });

    const result = await github.run();

    assert.equal(result.login, 'octocat');
    assert.deepEqual(github.calls.workos, [
      { url: `https://api.workos.com/user_management/users/${ALICE}/identities`, authorization: `Bearer ${WORKOS_KEY}` },
    ]);
  });

  test('without a GitHub login, it changes nothing and tells how to add one', async () => {
    const github = setup({ logins: '', identities: [{ idp_id: '1234', type: 'OAuth', provider: 'GoogleOAuth' }] });

    const result = await github.run();

    assert.equal(result.requested, false);
    assert.match(result.message, new RegExp(`${ALICE}=<GitHub login>`));
    assert.doesNotMatch(result.message, /sk_test/);
    assert.deepEqual(github.calls.setBody, []);
    assert.deepEqual(github.calls.requestReview, []);
  });

  test('keeps the mention when GitHub refuses the review request', async () => {
    const github = setup({ refuseReview: new Error('Reviews may only be requested from collaborators.') });

    const result = await github.run();

    assert.equal(result.requested, false);
    assert.equal(result.login, 'alice-gh');
    assert.match(result.message, /only be requested from collaborators/);
    assert.equal(github.calls.setBody.length, 1);
  });

  test('changes nothing on a pull request that is not from the work branch', async () => {
    for (const pullRequest of [{ headBranch: 'someone-else' }, { headRepository: 'fork/opencrvs-core' }, { state: 'closed' }]) {
      const github = setup({ pullRequest });

      const result = await github.run();

      assert.equal(result.requested, false);
      assert.deepEqual(github.calls.setBody, []);
      assert.deepEqual(github.calls.requestReview, []);
    }
  });

  test('changes nothing outside a Factory card session', async () => {
    const github = setup({ inFactorySession: false });

    assert.equal((await github.run()).requested, false);
    assert.deepEqual(github.calls.setBody, []);
  });

  test('does not accept a link that is not a GitHub pull request', async () => {
    const github = setup();

    // The input schema refuses the link, so the tool code does not run.
    assert.notEqual((await github.run('https://github.com/opencrvs/opencrvs-core/issues/77')).requested, true);
    assert.deepEqual(github.calls.setBody, []);
    assert.deepEqual(github.calls.requestReview, []);
  });
});

describe('findApprover', () => {
  test('agent and automation moves do not count', () => {
    const theCard = card({
      stageHistory: [
        { stage: 'intake', enteredAt: '2026-12-01T08:00:00Z', by: BOB },
        { stage: 'planning', enteredAt: '2026-12-01T09:00:00Z', by: 'github:opencrvs' },
        { stage: 'execute', enteredAt: '2026-12-01T10:00:00Z', by: 'agent:binding-1' },
        { stage: 'pr-review', enteredAt: '2026-12-01T11:00:00Z', by: 'factory-rule-dispatcher' },
      ],
    });

    assert.deepEqual(findApprover(theCard, []), { userId: BOB, at: '2026-12-01T08:00:00Z', did: 'moved', stage: 'intake' });
  });

  test('approvals for other cards do not count', () => {
    assert.equal(findApprover(card(), [approval(BOB, '2026-12-01T12:00:00Z', 'card-2')])?.userId, ALICE);
  });

  test('without a person on the card, it takes the person who started its session', () => {
    const theCard = card({ stageHistory: [], sessions: { work: { startedBy: BOB } } });

    assert.equal(findApprover(theCard, [])?.did, 'started');
    assert.equal(findApprover(theCard, [])?.userId, BOB);
    assert.equal(findApprover(card({ stageHistory: [] }), []), null);
  });
});

test('parseGithubLogins reads user ids and logins, and refuses other entries', () => {
  assert.deepEqual(
    [...parseGithubLogins(` ${ALICE}=alice-gh,\n${BOB}=bob `)],
    [
      [ALICE, 'alice-gh'],
      [BOB, 'bob'],
    ],
  );
  assert.equal(parseGithubLogins(undefined).size, 0);
  assert.throws(() => parseGithubLogins('alice@example.org=alice'), /incorrect entry/);
  assert.throws(() => parseGithubLogins(`${ALICE}=-bad-`), /incorrect entry/);
  assert.throws(() => parseGithubLogins(ALICE), /incorrect entry/);
});

test('the integration gives every session the tool, and its diagnostics have no key', async () => {
  const integration = new ApproverReviewIntegration({
    cards: () => assert.fail('not used'),
    audit: () => assert.fail('not used'),
    github: {} as never,
    githubLogins: parseGithubLogins(`${ALICE}=alice-gh`),
    workosApiKey: WORKOS_KEY,
  });

  assert.deepEqual(Object.keys(await integration.agentTools()), ['request_review_from_approver']);
  assert.deepEqual(integration.diagnostics(), { configured: true, listedLogins: 1, workosLookup: true, tools: ['request_review_from_approver'] });
});
