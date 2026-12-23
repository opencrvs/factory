import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { AuditEvent, Card } from './approver-review.ts';
import { assigneeCandidates, createdPullRequestUrls, PullRequestAssigneeIntegration, type LabelEvent } from './pull-request-assignee.ts';

const ORG = 'org_01TEST';
const PROJECT = 'project-1';
const SESSION = 'session-1';
const ADDRESS = { orgId: ORG, factoryProjectId: PROJECT, sessionId: SESSION };
const PR_URL = 'https://github.com/opencrvs/opencrvs-core/pull/77';
const ISSUE_URL = 'https://github.com/opencrvs/opencrvs-core/issues/123';
const ALICE = 'user_01ALICE';
const BOB = 'user_01BOB';
const APP = 'opencrvs-factory[bot]';

const noPerson = [
  { stage: 'intake', enteredAt: '2026-12-01T08:00:00Z', by: 'factory-rule-dispatcher' },
  { stage: 'planning', enteredAt: '2026-12-01T08:05:00Z', by: 'factory-rule-dispatcher' },
  { stage: 'execute', enteredAt: '2026-12-01T10:00:00Z', by: 'agent:binding-1' },
];

function card(overrides: Partial<Card> = {}): Card {
  return {
    id: 'card-1',
    createdAt: new Date('2026-12-01T08:00:00Z'),
    stageHistory: noPerson,
    sessions: { work: { startedBy: 'factory-project:project-1' } },
    workItem: { labels: ['AI Friendly', '🚧 Work in progress'], author: 'carol-gh', url: ISSUE_URL },
    ...overrides,
  };
}

function labeled(label: string, actor: string, at: string, actorType = 'User'): LabelEvent {
  return { label, actor, actorType, at };
}

function approval(actorId: string, occurredAt: string, cardId = 'card-1'): AuditEvent {
  return {
    actorId,
    action: 'factory.run.approved',
    targets: [{ type: 'session', id: SESSION }, { type: 'work_item', id: cardId }],
    metadata: { toolName: 'submit_plan' },
    occurredAt: new Date(occurredAt),
  };
}

function setup({
  theCard = card(),
  approvals = [] as AuditEvent[],
  labelEvents = [] as LabelEvent[],
  logins = new Map([
    [ALICE, 'alice-gh'],
    [BOB, 'bob-gh'],
  ]),
  noAccess = [] as string[],
  automated = false,
  inFactorySession = true,
} = {}) {
  const calls = { assign: [] as string[], labelEvents: [] as string[] };
  const integration = new PullRequestAssigneeIntegration({
    cards: () => ({
      findActiveRunBindingForSession: async input => {
        assert.deepEqual(input, ADDRESS);
        return { workItemId: theCard.id, branch: 'factory/issue-123' };
      },
      get: async ({ id }) => (id === theCard.id ? theCard : null),
    }),
    audit: () => ({ list: async () => ({ events: approvals }) }),
    github: {
      labelEvents: async issue => {
        calls.labelEvents.push(`${issue.owner}/${issue.repo}#${issue.number}`);
        return labelEvents;
      },
      assign: async (ref, login) => {
        assert.deepEqual(ref, { owner: 'opencrvs', repo: 'opencrvs-core', number: 77 });
        calls.assign.push(login);
        return noAccess.includes(login) ? [] : [login];
      },
      loginForAccountId: async () => null,
    },
    githubLogins: logins,
    isAutomated: () => automated,
    sessionAddress: () => (inFactorySession ? ADDRESS : null),
  });
  const observe = (toolContext: Parameters<PullRequestAssigneeIntegration['postToolObserver']>[0]['toolContext']) =>
    integration.postToolObserver({ toolContext });
  return { integration, calls, observe };
}

const ghPrCreate = { toolName: 'execute_command', input: { command: 'gh pr create --fill' }, output: { stdout: `${PR_URL}\n` }, context: {} };

describe('PullRequestAssigneeIntegration', () => {
  test('assigns the pull request that gh pr create opened to the last person who moved the card', async () => {
    const stageHistory = [...noPerson.slice(0, 1), { stage: 'planning', enteredAt: '2026-12-01T09:00:00Z', by: ALICE }, ...noPerson.slice(2)];
    const github = setup({ theCard: card({ stageHistory }), labelEvents: [labeled('AI Friendly', 'dave-gh', '2026-12-01T07:59:00Z')] });

    await github.observe(ghPrCreate);

    assert.deepEqual(github.calls.assign, ['alice-gh']);
  });

  test('without a person who moved the card, assigns the person who added the label that brought it into intake', async () => {
    const github = setup({ labelEvents: [labeled('AI Friendly', 'dave-gh', '2026-12-01T07:59:55Z')] });

    const result = await github.integration.assign(ADDRESS, PR_URL);

    assert.equal(result.status, 'assigned');
    assert.deepEqual(github.calls.assign, ['dave-gh']);
    assert.deepEqual(github.calls.labelEvents, ['opencrvs/opencrvs-core#123']);
  });

  test('a later plan approval decides over an earlier move', async () => {
    const stageHistory = [...noPerson.slice(0, 1), { stage: 'planning', enteredAt: '2026-12-01T09:00:00Z', by: ALICE }, ...noPerson.slice(2)];
    const github = setup({ theCard: card({ stageHistory }), approvals: [approval(BOB, '2026-12-01T09:30:00Z'), approval(ALICE, '2026-12-01T09:40:00Z', 'card-2')] });

    await github.integration.assign(ADDRESS, PR_URL);

    assert.deepEqual(github.calls.assign, ['bob-gh']);
  });

  test('without any person on the card, assigns the author of the issue', async () => {
    const github = setup();

    await github.integration.assign(ADDRESS, PR_URL);

    assert.deepEqual(github.calls.assign, ['carol-gh']);
  });

  test('goes to the next person when a person has no GitHub login or no access to the repository', async () => {
    const stageHistory = [...noPerson, { stage: 'execute', enteredAt: '2026-12-01T11:00:00Z', by: 'user_01NOLOGIN' }, { stage: 'execute', enteredAt: '2026-12-01T10:30:00Z', by: BOB }];
    const github = setup({ theCard: card({ stageHistory }), noAccess: ['bob-gh'], labelEvents: [labeled('AI Friendly', 'dave-gh', '2026-12-01T07:59:00Z')] });

    const result = await github.integration.assign(ADDRESS, PR_URL);

    assert.deepEqual(github.calls.assign, ['bob-gh', 'dave-gh']);
    assert.equal(result.status, 'assigned');
  });

  test('a card of an automated input that no person moved gets no assignee', async () => {
    const github = setup({
      theCard: card({ workItem: { labels: ['factory:start'], author: APP, url: ISSUE_URL } }),
      labelEvents: [labeled('factory:start', APP, '2026-12-01T08:00:00Z', 'Bot')],
      automated: true,
    });

    const result = await github.integration.assign(ADDRESS, PR_URL);

    assert.equal(result.status, 'automated');
    assert.deepEqual(github.calls.assign, []);
    assert.deepEqual(github.calls.labelEvents, []);
  });

  test('a card of an automated input that a person moved gets that person', async () => {
    const stageHistory = [...noPerson, { stage: 'execute', enteredAt: '2026-12-01T11:00:00Z', by: ALICE }];
    const github = setup({ theCard: card({ stageHistory, workItem: { labels: ['trivy'], author: 'scanner-person', url: ISSUE_URL } }), automated: true });

    await github.integration.assign(ADDRESS, PR_URL);

    assert.deepEqual(github.calls.assign, ['alice-gh']);
  });

  test('assigns the release notes pull request that release_publish opened', async () => {
    const github = setup({ theCard: card({ stageHistory: [...noPerson, { stage: 'release', enteredAt: '2026-12-01T12:00:00Z', by: ALICE }] }) });

    await github.observe({
      toolName: 'release_publish',
      input: { version: '2.1.5' },
      output: { status: 'released', releaseNotes: { status: 'opened', url: PR_URL, files: [] } },
      context: {},
    });

    assert.deepEqual(github.calls.assign, ['alice-gh']);
  });

  test('changes nothing outside a Factory card session, and never throws', async () => {
    const github = setup({ inFactorySession: false });

    await github.observe(ghPrCreate);

    assert.deepEqual(github.calls.assign, []);
  });
});

describe('createdPullRequestUrls', () => {
  test('finds the pull request of gh pr create, of the source control tool and of the release notes tools', () => {
    assert.deepEqual(createdPullRequestUrls(ghPrCreate), [PR_URL]);
    assert.deepEqual(createdPullRequestUrls({ toolName: 'source_control_create_change_request', input: {}, output: { url: `${PR_URL}/` }, context: {} }), [PR_URL]);
    assert.deepEqual(createdPullRequestUrls({ toolName: 'hotfix_release_notes', input: {}, output: JSON.stringify({ status: 'updated', url: PR_URL, files: [] }), context: {} }), [PR_URL]);
  });

  test('ignores other tools, failed calls, and release notes that opened nothing', () => {
    assert.deepEqual(createdPullRequestUrls({ toolName: 'execute_command', input: { command: 'gh pr view 77' }, output: { stdout: PR_URL }, context: {} }), []);
    assert.deepEqual(createdPullRequestUrls({ ...ghPrCreate, error: new Error('failed') }), []);
    assert.deepEqual(createdPullRequestUrls({ toolName: 'hotfix_status', input: {}, output: { status: 'opened', url: PR_URL }, context: {} }), []);
    assert.deepEqual(createdPullRequestUrls({ toolName: 'release_publish', input: {}, output: { releaseNotes: { status: 'unchanged', files: [], message: '' } }, context: {} }), []);
  });
});

describe('assigneeCandidates', () => {
  test('bots, agents and automation never count', () => {
    const theCard = card({
      stageHistory: [...noPerson, { stage: 'done', enteredAt: '2026-12-01T12:00:00Z', by: 'github:octocat' }],
      sessions: { work: { startedBy: 'factory-project:project-1' } },
      workItem: { labels: ['AI Friendly'], author: 'dependabot[bot]', url: ISSUE_URL },
    });
    const candidates = assigneeCandidates({ card: theCard, approvals: [], labelEvents: [labeled('AI Friendly', 'github-actions[bot]', '2026-12-01T07:59:00Z', 'Bot')], automated: false });

    assert.deepEqual(candidates, []);
  });

  test('takes the label that brought the card in, not a label that a person added later', () => {
    const candidates = assigneeCandidates({
      card: card({ workItem: { labels: ['AI Friendly', '2.2 regression'], author: null, url: ISSUE_URL } }),
      approvals: [],
      labelEvents: [
        labeled('bug', 'erin-gh', '2026-12-01T07:00:00Z'),
        labeled('AI Friendly', 'dave-gh', '2026-12-01T07:59:00Z'),
        labeled('2.2 regression', 'erin-gh', '2026-12-02T10:00:00Z'),
      ],
      automated: false,
    });

    assert.deepEqual(candidates, [{ login: 'dave-gh', did: 'labeled', label: 'AI Friendly', at: '2026-12-01T07:59:00Z' }]);
  });

  test('a person who opened the issue and added the label comes only once', () => {
    const candidates = assigneeCandidates({ card: card(), approvals: [], labelEvents: [labeled('AI Friendly', 'Carol-GH', '2026-12-01T07:59:00Z')], automated: false });

    assert.deepEqual(
      candidates.map(candidate => candidate.did),
      ['labeled'],
    );
  });
});
