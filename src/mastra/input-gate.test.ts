import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { cardsToStart, createGateSweep, inputGateCard, parseInputsOff, type GateCard, type GateCardSource, type GateOptions } from './input-gate.ts';

const APP = 'opencrvs-factory[bot]';

/** The findings table, for the sweep: every issue is from the flaky-e2e input. */
const allFlaky = async (issues: readonly { owner: string; repo: string; number: number }[]) =>
  new Map(issues.map(issue => [`${issue.owner}/${issue.repo}#${issue.number}`, 'flaky-e2e']));
const OPTIONS: GateOptions = {
  boardKey: 'automations',
  appLogin: APP,
  startLabel: 'factory:start',
  maxActive: 3,
  off: new Set(),
};

let nextNumber = 1;

function card(overrides: Partial<GateCard> & { phase?: string } = {}): GateCard {
  const number = nextNumber++;
  return {
    board: 'automations',
    phase: 'intake',
    phaseHistory: [overrides.phase ?? 'intake'],
    labels: [],
    source: 'flaky-e2e',
    author: APP,
    state: 'open',
    hasOpenPullRequest: false,
    issue: { owner: 'opencrvs', repo: 'opencrvs-core', number },
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, number)),
    ...overrides,
  };
}

const started = (cards: GateCard[], options: Partial<GateOptions> = {}, recent?: Set<string>) =>
  cardsToStart(cards, { ...OPTIONS, ...options }, recent).map(({ issue }) => issue.number);

describe('cardsToStart', () => {
  test('starts the oldest waiting cards until the source has 3 active cards', () => {
    const cards = [card({ phase: 'triage' }), card(), card(), card(), card()];

    assert.deepEqual(started(cards), [cards[1]!.issue!.number, cards[2]!.issue!.number]);
  });

  test('starts nothing when the source already has 3 cards in the active phases', () => {
    const cards = [card({ phase: 'root-cause' }), card({ phase: 'execute' }), card({ phase: 'pr-review' }), card()];

    assert.deepEqual(started(cards), []);
  });

  test('counts each source on its own', () => {
    const busy = [card({ phase: 'planning' }), card({ phase: 'planning' }), card({ phase: 'planning' }), card()];
    const other = card({ source: 'perf-budget' });

    assert.deepEqual(started([...busy, other]), [other.issue!.number]);
  });

  test('does not count cards that wait for a person', () => {
    const cards = [
      card({ phase: 'needs-person', phaseHistory: ['intake', 'triage', 'root-cause', 'needs-person'] }),
      card({ phase: 'intake', labels: ['factory:start'], phaseHistory: ['intake', 'triage', 'intake'] }),
      card({ phase: 'done', phaseHistory: ['intake', 'triage', 'done'] }),
      card(),
    ];

    assert.deepEqual(started(cards), [cards[3]!.issue!.number]);
  });

  test('counts a card with an open pull request in any phase, also Needs a person', () => {
    const withPullRequest = card({ phase: 'needs-person', phaseHistory: ['intake', 'triage', 'execute', 'needs-person'], hasOpenPullRequest: true });
    const waiting = card();

    assert.deepEqual(started([withPullRequest, waiting], { maxActive: 1 }), []);
    assert.deepEqual(started([{ ...withPullRequest, hasOpenPullRequest: false }, waiting], { maxActive: 1 }), [waiting.issue!.number]);
  });

  test('a card that came back to Intake is not started again', () => {
    const back = card({ phase: 'intake', phaseHistory: ['intake', 'triage', 'intake'] });

    assert.deepEqual(started([back]), []);
  });

  test('counts a card that has the start label but did not move yet, and a card that it started a moment ago', () => {
    const labelled = card({ labels: ['factory:start'] });
    const justStarted = card();
    const waiting = [card(), card()];

    assert.deepEqual(started([labelled, justStarted, ...waiting], {}, new Set([`opencrvs/opencrvs-core#${justStarted.issue!.number}`])), [
      waiting[0]!.issue!.number,
    ]);
  });

  test('ignores cards that a person filed, closed issues, cards on other boards and issues that the findings table does not know', () => {
    const cards = [card({ author: 'riku' }), card({ state: 'closed' }), card({ board: 'performance-tracking' }), card({ board: 'work' }), card({ source: null })];

    assert.deepEqual(started(cards), []);
  });

  test('starts nothing for an input that is off', () => {
    const cards = [card(), card({ source: 'perf-budget' })];

    assert.deepEqual(started(cards, { off: parseInputsOff('flaky-e2e') }), [cards[1]!.issue!.number]);
    assert.deepEqual(started(cards, { off: parseInputsOff('all') }), []);
  });
});

describe('cardsToStart for the Trivy scan', () => {
  const trivy = (overrides: Partial<GateCard> = {}) => {
    const issue = card();
    return { ...issue, author: 'riku', labels: ['trivy'], source: 'trivy', issue: { ...issue.issue!, repo: 'security' }, ...overrides };
  };

  test('starts an issue of the scan, although the Factory app did not file it', () => {
    const first = trivy();
    assert.deepEqual(started([first, trivy()], { maxActive: 1 }), [first.issue!.number]);
  });

  test('does not start other issues of the security repository, or an input that is off', () => {
    assert.deepEqual(started([trivy({ labels: ['security-scan'] })]), []);
    assert.deepEqual(started([trivy()], { off: new Set(['trivy']) }), []);
  });
});

describe('inputGateCard', () => {
  test('reads the phase, the history, the issue and an open pull request of a Factory card', () => {
    const gateCard = inputGateCard({
      board: 'automations',
      stages: ['intake'],
      stageHistory: [{ stage: 'intake' }],
      workItem: {
        labels: [],
        author: APP,
        state: 'open',
        url: 'https://github.com/opencrvs/opencrvs-core/issues/123',
        createdAt: '2026-12-01T00:00:00Z',
        sources: [
          { sourceType: 'issue', state: 'open' },
          { sourceType: 'pull-request', state: 'open' },
        ],
      },
    });
    const merged = inputGateCard({
      board: 'automations',
      stages: ['done'],
      stageHistory: [],
      workItem: { labels: [], author: APP, state: 'closed', url: null, createdAt: new Date(), sources: [{ sourceType: 'pull-request', state: 'merged' }] },
    });

    assert.deepEqual(gateCard.issue, { owner: 'opencrvs', repo: 'opencrvs-core', number: 123 });
    assert.equal(gateCard.hasOpenPullRequest, true);
    assert.equal(merged.hasOpenPullRequest, false);
    assert.equal(gateCard.phase, 'intake');
    assert.deepEqual(gateCard.phaseHistory, ['intake']);
  });

  test('has no issue for a pull request card', () => {
    const gateCard = inputGateCard({
      board: 'work',
      stages: ['pr-review'],
      stageHistory: [],
      workItem: { labels: [], author: APP, state: 'open', url: 'https://github.com/opencrvs/opencrvs-core/pull/9', createdAt: new Date() },
    });

    assert.equal(gateCard.issue, null);
  });
});

describe('the gate sweep', () => {
  function source(issueNumbers: number[]): GateCardSource {
    return {
      projects: async () => [{ id: 'p1', orgId: 'o1' }],
      cards: async () =>
        issueNumbers.map(number => ({
          id: `card-${number}`,
          board: 'automations',
          stages: ['intake'],
          stageHistory: [{ stage: 'intake' }],
          workItem: {
            labels: [],
            author: APP,
            state: 'open',
            url: `https://github.com/opencrvs/opencrvs-core/issues/${number}`,
            createdAt: new Date(Date.UTC(2026, 11, 1, 0, number)),
          },
        })),
    };
  }

  test('knows the source of a Trivy issue with no row in the findings table', async () => {
    const [raw] = await source([151]).cards({ orgId: 'o1', factoryProjectId: 'p1' });
    const workItem = { ...raw!.workItem, author: 'riku', labels: ['trivy'], url: 'https://github.com/opencrvs/security/issues/151' };
    const sweep = createGateSweep({
      ...OPTIONS,
      sources: async () => new Map(),
      cards: { projects: async () => [{ id: 'p1', orgId: 'o1' }], cards: async () => [{ ...raw!, workItem }] },
      github: { addLabel: async () => {}, removeLabel: async () => {} },
    });

    assert.deepEqual(await sweep(), ['opencrvs/security#151']);
  });

  test('adds the start label, and does not start more while the webhook is on its way', async () => {
    const labelled: string[] = [];
    let time = 0;
    const sweep = createGateSweep({
      ...OPTIONS,
      sources: allFlaky,
      maxActive: 2,
      cards: source([1, 2, 3, 4]),
      github: { addLabel: async (issue, label) => void labelled.push(`${issue.number} ${label}`), removeLabel: async () => {} },
      now: () => time,
    });

    assert.deepEqual(await sweep(), ['opencrvs/opencrvs-core#1', 'opencrvs/opencrvs-core#2']);
    // The cards do not show the label yet.
    assert.deepEqual(await sweep(), []);
    time = 31 * 60_000;
    // After 30 minutes the gate forgets them. A card that still has no label in Intake is started again.
    assert.deepEqual(await sweep(), ['opencrvs/opencrvs-core#1', 'opencrvs/opencrvs-core#2']);
    assert.deepEqual(labelled.slice(0, 2), ['1 factory:start', '2 factory:start']);
  });

  test('counts and labels a card once when Factory gives the same card for two projects', async () => {
    const labelled: string[] = [];
    const one = source([1, 2]);
    const twice: GateCardSource = {
      projects: async () => [
        { id: 'p1', orgId: 'o1' },
        { id: 'p2', orgId: 'o1' },
      ],
      cards: one.cards,
    };
    const sweep = createGateSweep({
      ...OPTIONS,
      sources: allFlaky,
      maxActive: 2,
      cards: twice,
      github: { addLabel: async issue => void labelled.push(`${issue.number}`), removeLabel: async () => {} },
    });

    assert.deepEqual(await sweep(), ['opencrvs/opencrvs-core#1', 'opencrvs/opencrvs-core#2']);
    assert.deepEqual(labelled, ['1', '2']);
  });

  test('starts our card when another project has its own card for the same issue on another board', async () => {
    // As in production: a project of another organization syncs opencrvs-core too, and comes first.
    const labelled: string[] = [];
    const theirs = { ...(await source([1]).cards({ orgId: 'o2', factoryProjectId: 'p2' }))[0]!, id: 'their-card', board: 'work' };
    const two: GateCardSource = {
      projects: async () => [
        { id: 'p2', orgId: 'o2' },
        { id: 'p1', orgId: 'o1' },
      ],
      cards: async scope => (scope.factoryProjectId === 'p2' ? [theirs] : source([1]).cards(scope)),
    };
    const sweep = createGateSweep({
      ...OPTIONS,
      sources: allFlaky,
      cards: two,
      github: { addLabel: async issue => void labelled.push(`${issue.number}`), removeLabel: async () => {} },
    });

    assert.deepEqual(await sweep(), ['opencrvs/opencrvs-core#1']);
    assert.deepEqual(labelled, ['1']);
  });

  test('adds the label again to a card that still waits in Intake with it after 10 minutes', async () => {
    const calls: string[] = [];
    let time = 0;
    let withLabel = true;
    const cards: GateCardSource = {
      projects: async () => [{ id: 'p1', orgId: 'o1' }],
      cards: async () =>
        (await source([1]).cards({ orgId: 'o1', factoryProjectId: 'p1' })).map(card => ({
          ...card,
          workItem: { ...card.workItem, labels: withLabel ? ['factory:start'] : [] },
        })),
    };
    const sweep = createGateSweep({
      ...OPTIONS,
      sources: allFlaky,
      cards,
      github: {
        addLabel: async (issue, label) => void calls.push(`add ${issue.number} ${label}`),
        removeLabel: async (issue, label) => void calls.push(`remove ${issue.number} ${label}`),
      },
      now: () => time,
    });

    assert.deepEqual(await sweep(), []);
    time = 9 * 60_000;
    assert.deepEqual(await sweep(), [], 'it waits 10 minutes');
    time = 10 * 60_000;
    assert.deepEqual(await sweep(), ['opencrvs/opencrvs-core#1']);
    assert.deepEqual(calls, ['remove 1 factory:start', 'add 1 factory:start']);
    time = 15 * 60_000;
    assert.deepEqual(await sweep(), [], 'the next try is 10 minutes after the last one');
    withLabel = false;
    time = 30 * 60_000;
    await sweep();
    assert.equal(calls.filter(call => call.startsWith('remove')).length, 1, 'a card that moved on is forgotten');
  });

  test('starts no card whose issue the findings table does not know', async () => {
    const labelled: string[] = [];
    const sweep = createGateSweep({
      ...OPTIONS,
      sources: async () => new Map(),
      cards: source([1]),
      github: { addLabel: async issue => void labelled.push(`${issue.number}`), removeLabel: async () => {} },
    });

    assert.deepEqual(await sweep(), []);
    assert.deepEqual(labelled, []);
  });

  test('keeps going when GitHub refuses a label', async () => {
    const sweep = createGateSweep({
      ...OPTIONS,
      sources: allFlaky,
      cards: source([1, 2]),
      github: {
        addLabel: async issue => {
          if (issue.number === 1) throw new Error('Not Found');
        },
        removeLabel: async () => {},
      },
    });

    assert.deepEqual(await sweep(), ['opencrvs/opencrvs-core#2']);
  });
});
