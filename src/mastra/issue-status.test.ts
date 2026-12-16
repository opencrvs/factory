import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  IssueStatusIntegration,
  IssueStatusWorker,
  parseProjectRef,
  reasonToKeep,
  SeenEvents,
  statusEvents,
  sweepIssueStatus,
  type FactoryPullRequest,
  type IssueOnProject,
  type IssueRef,
  type IssueStatusGithub,
  type StatusCard,
  type StatusSteps,
} from './issue-status.ts';

const STEPS: StatusSteps = { stages: { execute: 'In Development' }, pullRequests: { inReview: 'In Code Review', merged: 'Ready for release' } };
const OPTIONS = ['Triage', 'Backlog', 'Ready to build', 'In Development', 'In Code Review', 'Ready for release', 'Ready for QA', 'Completed'];
const FROM = new Date('2026-12-08T10:00:00Z');
const TO = new Date('2026-12-08T10:02:00Z');
const IN_WINDOW = '2026-12-08T10:01:00Z';
const BEFORE = '2026-12-08T09:00:00Z';
const ISSUE_123: IssueRef = { owner: 'opencrvs', repo: 'opencrvs-core', number: 123 };
const ISSUE_456: IssueRef = { owner: 'opencrvs', repo: 'opencrvs-core', number: 456 };

function card(enteredBuildAt: string, url = 'https://github.com/opencrvs/opencrvs-core/issues/123'): StatusCard {
  return {
    externalSource: { integrationId: 'github', type: 'issue', url },
    stageHistory: [
      { stage: 'planning', enteredAt: BEFORE },
      { stage: 'execute', enteredAt: enteredBuildAt },
    ],
  };
}

function pullRequest(overrides: Partial<FactoryPullRequest> = {}): FactoryPullRequest {
  return {
    url: 'https://github.com/opencrvs/opencrvs-core/pull/77',
    state: 'OPEN',
    isDraft: false,
    createdAt: IN_WINDOW,
    readyAt: null,
    mergedAt: null,
    closes: [ISSUE_123],
    ...overrides,
  };
}

function events(cards: StatusCard[], pullRequests: FactoryPullRequest[], steps: StatusSteps = STEPS) {
  return statusEvents({ cards, pullRequests, from: FROM, to: TO, steps }).map(
    ({ issue, status, at }) => `${issue.number} ${status} ${at}`,
  );
}

describe('statusEvents', () => {
  test('a card that entered the build phase in the window', () => {
    assert.deepEqual(events([card(IN_WINDOW)], []), [`123 In Development ${IN_WINDOW}`]);
    assert.deepEqual(events([card(BEFORE)], []), []);
    assert.deepEqual(events([card('2026-12-08T10:02:00Z')], []), [], 'the end of the window is not in it');
  });

  test('only cards from a GitHub issue', () => {
    assert.deepEqual(events([{ ...card(IN_WINDOW), externalSource: null }], []), []);
    assert.deepEqual(events([card(IN_WINDOW, 'https://github.com/opencrvs/opencrvs-core/pull/5')], []), []);
    assert.deepEqual(events([{ ...card(IN_WINDOW), externalSource: { integrationId: 'linear', type: 'issue', url: 'https://github.com/opencrvs/opencrvs-core/issues/123' } }], []), []);
  });

  test('a pull request that opened, or is ready for review, in the window', () => {
    assert.deepEqual(events([], [pullRequest()]), [`123 In Code Review ${IN_WINDOW}`]);
    assert.deepEqual(events([], [pullRequest({ createdAt: BEFORE, readyAt: IN_WINDOW })]), [`123 In Code Review ${IN_WINDOW}`]);
    assert.deepEqual(events([], [pullRequest({ createdAt: BEFORE })]), []);
    assert.deepEqual(events([], [pullRequest({ isDraft: true })]), [], 'a draft is not ready for review');
    assert.deepEqual(events([], [pullRequest({ state: 'CLOSED' })]), []);
  });

  test('a pull request that merged in the window', () => {
    assert.deepEqual(events([], [pullRequest({ state: 'MERGED', createdAt: BEFORE, mergedAt: IN_WINDOW })]), [`123 Ready for release ${IN_WINDOW}`]);
    assert.deepEqual(events([], [pullRequest({ state: 'MERGED', mergedAt: BEFORE })]), [], 'an old merge does not count, also when the pull request opened in the window');
  });

  test('one step for each issue that the pull request closes, oldest step first', () => {
    assert.deepEqual(events([card('2026-12-08T10:01:30Z')], [pullRequest({ closes: [ISSUE_123, ISSUE_456] })]), [
      `123 In Code Review ${IN_WINDOW}`,
      `456 In Code Review ${IN_WINDOW}`,
      '123 In Development 2026-12-08T10:01:30Z',
    ]);
  });

  test('a status for each stage of the steps that the card entered in the window', () => {
    const steps: StatusSteps = { stages: { execute: 'In Development', disclose: 'Disclosed' } };
    const moved: StatusCard = {
      ...card(BEFORE),
      stageHistory: [
        { stage: 'execute', enteredAt: BEFORE },
        { stage: 'merging', enteredAt: '2026-12-08T10:00:30Z' },
        { stage: 'disclose', enteredAt: IN_WINDOW },
      ],
    };

    assert.deepEqual(events([moved], [], steps), [`123 Disclosed ${IN_WINDOW}`]);
  });

  test('only the cards on the board of the steps', () => {
    const steps: StatusSteps = { ...STEPS, board: 'hotfix' };

    assert.deepEqual(events([{ ...card(IN_WINDOW), board: 'hotfix' }], [], steps), [`123 In Development ${IN_WINDOW}`]);
    assert.deepEqual(events([{ ...card(IN_WINDOW), board: 'work' }], [], steps), []);
    assert.deepEqual(events([card(IN_WINDOW)], [], steps), [], 'a card with no board');
  });

  test('only the issues of the repositories of the steps', () => {
    const steps: StatusSteps = { ...STEPS, repositories: ['OpenCRVS/Security'] };
    const security = card(IN_WINDOW, 'https://github.com/opencrvs/security/issues/137');
    const securityIssue: IssueRef = { owner: 'opencrvs', repo: 'security', number: 137 };

    assert.deepEqual(events([security, card(IN_WINDOW)], [], steps), [`137 In Development ${IN_WINDOW}`]);
    assert.deepEqual(events([], [pullRequest({ closes: [ISSUE_123, securityIssue] })], steps), [`137 In Code Review ${IN_WINDOW}`]);
  });

  test('no pull request steps when the steps have no pull request statuses', () => {
    assert.deepEqual(events([card(IN_WINDOW)], [pullRequest()], { stages: STEPS.stages }), [`123 In Development ${IN_WINDOW}`]);
  });
});

function onProject(status: string | null, overrides: Partial<IssueOnProject> = {}): IssueOnProject {
  return {
    projectId: 'PVT_1',
    projectTitle: 'OpenCRVS Core',
    fieldId: 'PVTSSF_1',
    options: OPTIONS.map((name, index) => ({ id: `option-${index}`, name })),
    item: { id: `PVTI_${status}`, status },
    ...overrides,
  };
}

function setup({
  cards = [card(IN_WINDOW)] as StatusCard[],
  pullRequests = [] as FactoryPullRequest[],
  statuses = new Map<number, IssueOnProject | null>([[123, onProject('Ready to build')]]),
  failSet = 0,
  steps = STEPS,
} = {}) {
  const calls = { since: [] as Date[], set: [] as string[] };
  let failures = failSet;
  const github: IssueStatusGithub = {
    factoryPullRequests: async since => {
      calls.since.push(since);
      return pullRequests;
    },
    issueOnProject: async issue => statuses.get(issue.number) ?? null,
    setStatus: async (issue, change) => {
      if (failures-- > 0) throw new Error('Something went wrong');
      calls.set.push(`${issue.number} ${change.optionId}`);
      // The next read sees the new status.
      const current = statuses.get(issue.number);
      const name = current?.options.find(option => option.id === change.optionId)?.name ?? null;
      if (current) statuses.set(issue.number, onProject(name));
    },
  };
  const deps = {
    cards: {
      projects: async () => [{ id: 'project-1', orgId: 'org-1' }],
      cards: async ({ factoryProjectId }: { factoryProjectId: string }) => (factoryProjectId === 'project-1' ? cards : []),
    },
    github,
    steps,
    seen: new SeenEvents(),
  };
  const sweep = () => sweepIssueStatus(deps, { from: FROM, to: TO });
  return { sweep, calls, statuses };
}

describe('sweepIssueStatus', () => {
  test('moves the issue forward', async () => {
    const github = setup();

    assert.deepEqual(await github.sweep(), ['Moved opencrvs/opencrvs-core#123 from "Ready to build" to "In Development"']);
    assert.deepEqual(github.calls.since, [FROM]);
    assert.deepEqual(github.calls.set, ['123 option-3']);
  });

  test('applies the steps of one window in order', async () => {
    const github = setup({ pullRequests: [pullRequest({ createdAt: '2026-12-08T10:01:30Z' })] });

    assert.deepEqual(await github.sweep(), [
      'Moved opencrvs/opencrvs-core#123 from "Ready to build" to "In Development"',
      'Moved opencrvs/opencrvs-core#123 from "In Development" to "In Code Review"',
    ]);
  });

  test('does not move an issue back', async () => {
    for (const status of ['In Development', 'In Code Review', 'Ready for QA']) {
      const github = setup({ statuses: new Map([[123, onProject(status)]]) });

      assert.deepEqual(await github.sweep(), []);
      assert.deepEqual(github.calls.set, []);
    }
  });

  test('changes nothing for an issue that is not on the project, or a project without the status', async () => {
    const notOnProject = new Map([[123, onProject(null, { item: null })]]);
    const noOption = new Map([[123, onProject('Backlog', { options: [{ id: 'option-0', name: 'Todo' }] })]]);
    const noProject = new Map<number, IssueOnProject | null>([[123, null]]);
    for (const statuses of [notOnProject, noOption, noProject]) {
      const github = setup({ statuses });

      assert.deepEqual(await github.sweep(), []);
      assert.deepEqual(github.calls.set, []);
    }
  });

  test('acts on each step once, also when the next window looks at it again', async () => {
    const github = setup();

    await github.sweep();
    // A person moves the issue back. The next sweep sees the same step again.
    github.statuses.set(123, onProject('Ready to build'));
    assert.deepEqual(await github.sweep(), []);
    assert.deepEqual(github.calls.set, ['123 option-3']);
  });

  test('does not search for pull requests when the steps have no pull request statuses', async () => {
    const github = setup({ steps: { stages: STEPS.stages } });

    assert.deepEqual(await github.sweep(), ['Moved opencrvs/opencrvs-core#123 from "Ready to build" to "In Development"']);
    assert.deepEqual(github.calls.since, []);
  });

  test('tries a step again after GitHub fails', async () => {
    const github = setup({ failSet: 1 });

    assert.deepEqual(await github.sweep(), []);
    assert.deepEqual(await github.sweep(), ['Moved opencrvs/opencrvs-core#123 from "Ready to build" to "In Development"']);
  });
});

describe('IssueStatusWorker', () => {
  test('each sweep looks back one overlap from the end of the last sweep', async () => {
    const windows: Array<{ from: string; to: string }> = [];
    let now = new Date('2026-12-08T10:00:00Z');
    let fail = false;
    const worker = new IssueStatusWorker(
      async window => {
        windows.push({ from: window.from.toISOString(), to: window.to.toISOString() });
        if (fail) throw new Error('GitHub is down');
      },
      { intervalMs: 60_000, overlapMs: 15 * 60_000, now: () => now },
    );

    await worker.tick();
    now = new Date('2026-12-08T10:02:00Z');
    fail = true;
    await worker.tick();
    now = new Date('2026-12-08T10:04:00Z');
    fail = false;
    await worker.tick();

    assert.deepEqual(windows, [
      { from: '2026-12-08T09:45:00.000Z', to: '2026-12-08T10:00:00.000Z' },
      { from: '2026-12-08T09:45:00.000Z', to: '2026-12-08T10:02:00.000Z' },
      // The failed sweep did not move the start.
      { from: '2026-12-08T09:45:00.000Z', to: '2026-12-08T10:04:00.000Z' },
    ]);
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
  assert.throws(() => parseProjectRef('opencrvs', 'FACTORY_HOTFIX_SECURITY_PROJECT'), /^Error: FACTORY_HOTFIX_SECURITY_PROJECT has an incorrect value/);
});

test('the integration runs one worker when Factory gives it the cards', () => {
  const integration = new IssueStatusIntegration({ github: {} as never, steps: STEPS });
  const keptCards = { projects: async () => [], cards: async () => [] };

  assert.equal(integration.id, 'issue-status');
  assert.deepEqual(
    integration.workers({ runtime: { keptCards } } as never).map(worker => worker.name),
    ['issue-status'],
  );
  assert.deepEqual(integration.workers({} as never), []);
  assert.deepEqual(integration.diagnostics(), { configured: true, stages: STEPS.stages, pullRequests: STEPS.pullRequests, board: null, repositories: null });
});

test('a second integration has its own name, for its id and its worker', () => {
  const steps: StatusSteps = { stages: { disclose: 'Disclosed' }, board: 'hotfix', repositories: ['opencrvs/security'] };
  const integration = new IssueStatusIntegration({ github: {} as never, steps, name: 'security-issue-status' });
  const keptCards = { projects: async () => [], cards: async () => [] };

  assert.equal(integration.id, 'security-issue-status');
  assert.deepEqual(
    integration.workers({ runtime: { keptCards } } as never).map(worker => worker.name),
    ['security-issue-status'],
  );
  assert.deepEqual(integration.diagnostics(), { configured: true, stages: steps.stages, pullRequests: null, board: 'hotfix', repositories: ['opencrvs/security'] });
});
