import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  createIssueStatusTool,
  IssueStatusIntegration,
  parseProjectRef,
  reasonToKeep,
  type IssueCard,
  type IssueOnProject,
  type IssueRef,
} from './issue-status.ts';

const ORG = 'org_01TEST';
const PROJECT = 'project-1';
const SESSION = 'session-1';
const ISSUE_URL = 'https://github.com/opencrvs/opencrvs-core/issues/123';
const OPTIONS = ['Triage', 'Backlog', 'Ready to build', 'In Development', 'In Code Review', 'Ready for release', 'Completed'];

function onProject(status: string | null, overrides: Partial<IssueOnProject> = {}): IssueOnProject {
  return {
    projectId: 'PVT_1',
    projectTitle: 'OpenCRVS Core',
    fieldId: 'PVTSSF_1',
    options: OPTIONS.map((name, index) => ({ id: `option-${index}`, name })),
    item: { id: 'PVTI_1', status },
    ...overrides,
  };
}

function setup({
  card = { externalSource: { integrationId: 'github', type: 'issue', url: ISSUE_URL } } as IssueCard | null,
  found = onProject('Ready to build') as IssueOnProject | null,
  failLookup = undefined as Error | undefined,
  inFactorySession = true,
} = {}) {
  const calls = { lookups: [] as IssueRef[], changes: [] as unknown[] };
  const tool = createIssueStatusTool({
    cards: () => ({
      findActiveRunBindingForSession: async input => {
        assert.deepEqual(input, { orgId: ORG, factoryProjectId: PROJECT, sessionId: SESSION });
        return card ? { workItemId: 'card-1' } : null;
      },
      get: async ({ id }) => (id === 'card-1' ? card : null),
    }),
    github: {
      issueOnProject: async issue => {
        if (failLookup) throw failLookup;
        calls.lookups.push(issue);
        return found;
      },
      setStatus: async (issue, change) => {
        calls.changes.push({ issue, ...change });
      },
    },
    status: 'In Development',
    sessionAddress: () => (inFactorySession ? { orgId: ORG, factoryProjectId: PROJECT, sessionId: SESSION } : null),
  });
  const run = () => tool.execute!({}, {} as never) as Promise<{ changed: boolean; message: string }>;
  return { run, calls };
}

describe('mark_issue_in_development', () => {
  test('moves the issue of the card to the status', async () => {
    const github = setup();

    const result = await github.run();

    assert.equal(result.changed, true);
    assert.equal(result.message, 'Moved opencrvs/opencrvs-core#123 from "Ready to build" to "In Development".');
    assert.deepEqual(github.calls.lookups, [{ owner: 'opencrvs', repo: 'opencrvs-core', number: 123 }]);
    assert.deepEqual(github.calls.changes, [
      { issue: { owner: 'opencrvs', repo: 'opencrvs-core', number: 123 }, projectId: 'PVT_1', itemId: 'PVTI_1', fieldId: 'PVTSSF_1', optionId: 'option-3' },
    ]);
  });

  test('moves an issue that has no status', async () => {
    assert.equal((await setup({ found: onProject(null) }).run()).changed, true);
  });

  test('does not move an issue back', async () => {
    for (const status of ['In Development', 'In Code Review', 'Completed']) {
      const github = setup({ found: onProject(status) });

      const result = await github.run();

      assert.equal(result.changed, false);
      assert.match(result.message, /did not change/);
      assert.deepEqual(github.calls.changes, []);
    }
  });

  test('changes nothing for an issue that is not on the project', async () => {
    const github = setup({ found: onProject('Backlog', { item: null }) });

    const result = await github.run();

    assert.equal(result.changed, false);
    assert.match(result.message, /is not on the project "OpenCRVS Core"/);
    assert.deepEqual(github.calls.changes, []);
  });

  test('changes nothing when the project has no such status', async () => {
    for (const found of [null, onProject('Backlog', { options: [{ id: 'option-0', name: 'Todo' }] })]) {
      const github = setup({ found });

      assert.equal((await github.run()).changed, false);
      assert.deepEqual(github.calls.changes, []);
    }
  });

  test('changes nothing for a card that does not come from a GitHub issue', async () => {
    const cards: IssueCard[] = [
      { externalSource: null },
      { externalSource: { integrationId: 'github', type: 'pull-request', url: 'https://github.com/opencrvs/opencrvs-core/pull/5' } },
      { externalSource: { integrationId: 'linear', type: 'issue', url: ISSUE_URL } },
    ];
    for (const card of cards) {
      const github = setup({ card });

      const result = await github.run();

      assert.equal(result.changed, false);
      assert.match(result.message, /does not come from a GitHub issue/);
      assert.deepEqual(github.calls.lookups, []);
    }
  });

  test('changes nothing outside a Factory card session', async () => {
    for (const github of [setup({ inFactorySession: false }), setup({ card: null })]) {
      assert.equal((await github.run()).changed, false);
      assert.deepEqual(github.calls.lookups, []);
    }
  });

  test('returns a message when GitHub fails', async () => {
    const result = await setup({ failLookup: new Error('Resource not accessible by integration') }).run();

    assert.equal(result.changed, false);
    assert.equal(result.message, 'Could not set the status of opencrvs/opencrvs-core#123 (Resource not accessible by integration).');
  });
});

test('reasonToKeep moves an issue only forward', () => {
  assert.equal(reasonToKeep(OPTIONS, 'Ready to build', 'In Development'), null);
  assert.equal(reasonToKeep(OPTIONS, null, 'In Development'), null);
  assert.equal(reasonToKeep(OPTIONS, 'Not an option', 'In Development'), null);
  assert.equal(reasonToKeep(OPTIONS, 'In Development', 'In Development'), 'is already "In Development"');
  assert.equal(reasonToKeep(OPTIONS, 'Completed', 'In Development'), 'is at "Completed", which comes after "In Development"');
});

test('parseProjectRef reads <organization>/<number>', () => {
  assert.deepEqual(parseProjectRef(' opencrvs/4 '), { owner: 'opencrvs', number: 4 });
  assert.equal(parseProjectRef(undefined), undefined);
  assert.equal(parseProjectRef(''), undefined);
  assert.throws(() => parseProjectRef('opencrvs'), /incorrect value/);
  assert.throws(() => parseProjectRef('https://github.com/orgs/opencrvs/projects/4'), /incorrect value/);
});

test('the integration gives every session the tool', async () => {
  const integration = new IssueStatusIntegration({ cards: () => assert.fail('not used'), github: {} as never, status: 'In Development' });

  assert.deepEqual(Object.keys(await integration.agentTools()), ['mark_issue_in_development']);
  assert.deepEqual(integration.diagnostics(), { configured: true, status: 'In Development', tools: ['mark_issue_in_development'] });
});
