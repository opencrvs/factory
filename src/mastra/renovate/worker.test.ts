import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { START_LABEL } from '../boards/automations.ts';
import { renovateBoard } from '../boards/renovate.ts';
import { RENOVATE_CONFIG } from './config.ts';
import { decide, RESEND_AFTER_MS, WORKER_PHASES, type RenovateAction, type Situation } from './decide.ts';
import type { Check } from './github.ts';
import { COMMIT_A, COMMIT_B, FakeRenovateGithub, MemoryPrescreenStore } from './test-support.ts';
import { closeComment, codeBlock, mergeRequestMessage, urgentMessage } from './messages.ts';
import { createRenovateSweep, type RenovateCard } from './worker.ts';

const GREEN: Check[] = RENOVATE_CONFIG.requiredChecks.map(name => ({ name, workflow: 'CI', done: true, failed: false, url: null }));
const RED: Check = { name: 'unit', workflow: 'CI', done: true, failed: true, url: 'https://github.com/opencrvs/opencrvs-core/actions/runs/7/job/70' };
const PENDING: Check = { ...RED, done: false, failed: false };

/** A card in Merge now that is ready to merge. */
function situation(change: Partial<Situation> = {}): Situation {
  return {
    phase: 'merge-now',
    movedByPerson: false,
    hasLeftIntake: true,
    labelWaitMs: 0,
    pullRequest: new FakeRenovateGithub().pull,
    checks: GREEN,
    attempts: new Map(),
    merge: { mergeable: 'MERGEABLE', reviewDecision: 'APPROVED' },
    prescreen: { headSha: COMMIT_A, verdict: 'merge-now', reason: 'Affected.', verdictAt: new Date(), mergeAskedAt: null },
    ...change,
  };
}

function decideFor(change: Partial<Situation> = {}): RenovateAction {
  return decide(situation(change), RENOVATE_CONFIG, START_LABEL);
}

function assertAction(action: RenovateAction, type: RenovateAction['type'], reason: RegExp): void {
  assert.equal(action.type, type);
  assert.match('reason' in action ? action.reason : '', reason);
}

function verdict(change: Partial<NonNullable<Situation['prescreen']>>): Situation['prescreen'] {
  return { ...situation().prescreen!, ...change };
}

describe('Intake', () => {
  const intake = { phase: 'intake', hasLeftIntake: false, prescreen: null };

  test('starts the prescreen when CI is complete, green or red', () => {
    assert.deepEqual(decideFor(intake), { type: 'start-prescreen' });
    assert.deepEqual(decideFor({ ...intake, checks: [...GREEN, RED] }), { type: 'start-prescreen' });
  });

  test('waits while a check runs, and while a required check did not start', () => {
    assertAction(decideFor({ ...intake, checks: [...GREEN, PENDING] }), 'wait', /CI is not complete: CI \/ unit/);
    assertAction(decideFor({ ...intake, checks: GREEN.slice(0, 1) }), 'wait', /e2e-tests, test-upgrade-script/);
    assertAction(decideFor({ ...intake, checks: [] }), 'wait', /CI is not complete/);
  });

  test('waits when the label is there, the card came back or the pull request is not a security update', () => {
    const { pullRequest } = situation();
    assertAction(decideFor({ ...intake, pullRequest: { ...pullRequest, labels: ['Security', START_LABEL] } }), 'wait', /has the label factory:start/);
    assertAction(decideFor({ ...intake, hasLeftIntake: true }), 'wait', /came back to Intake/);
    assertAction(decideFor({ ...intake, pullRequest: { ...pullRequest, labels: [] } }), 'wait', /does not have the label "Security"/);
  });
});

test('Intake sends the label again only when the card still waits after the time', () => {
  const { pullRequest } = situation();
  const labelled = { phase: 'intake', hasLeftIntake: false, prescreen: null, pullRequest: { ...pullRequest, labels: ['Security', START_LABEL] } };
  assert.equal(decideFor({ ...labelled, labelWaitMs: RESEND_AFTER_MS - 1 }).type, 'wait');
  assert.deepEqual(decideFor({ ...labelled, labelWaitMs: RESEND_AFTER_MS }), { type: 'resend-start-label' });
  // A person moved the card back, so a person starts it.
  assertAction(decideFor({ ...labelled, labelWaitMs: RESEND_AFTER_MS, hasLeftIntake: true }), 'wait', /came back to Intake/);
});

describe('Merge now', () => {
  test('asks one time to merge when CI is green', () => {
    assert.deepEqual(decideFor(), { type: 'ask-to-merge', approved: true });
    assert.deepEqual(decideFor({ merge: { mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED' } }), { type: 'ask-to-merge', approved: false });
    assertAction(decideFor({ prescreen: verdict({ mergeAskedAt: new Date() }) }), 'wait', /asked in Slack/);
  });

  test('sends a new commit back to Prescreen, also when CI is green or a person moved the card', () => {
    const prescreen = verdict({ headSha: COMMIT_B });
    for (const movedByPerson of [false, true]) {
      const action = decideFor({ prescreen, movedByPerson });
      assertAction(action, 'move', /new commit/);
      assert.equal(action.type === 'move' && action.to, 'prescreen');
    }
  });

  test('waits for the CI of a new commit before Prescreen, but not when conflicts stop CI', () => {
    const prescreen = verdict({ headSha: COMMIT_B });
    assertAction(decideFor({ prescreen, checks: [] }), 'wait', /new commit, and CI is not complete/);
    const close = { phase: 'close', prescreen: verdict({ verdict: 'close', headSha: COMMIT_B }), checks: [] };
    assertAction(decideFor(close), 'wait', /new commit, and CI is not complete/);
    assertAction(decideFor({ ...close, merge: { mergeable: 'CONFLICTING', reviewDecision: null } }), 'move', /new commit after the verdict/);
  });

  test('waits while CI runs', () => {
    assertAction(decideFor({ checks: [...GREEN, PENDING] }), 'wait', /CI is not complete/);
  });

  test('runs red CI again one time, and then asks a person with a ping', () => {
    assert.deepEqual(decideFor({ checks: [...GREEN, RED] }), { type: 'rerun-failed-jobs', runIds: [7] });
    const action = decideFor({ checks: [...GREEN, RED], attempts: new Map([[7, 2]]) });
    assert.deepEqual(action, { type: 'move', to: 'needs-person', reason: 'CI is red after a rerun: CI / unit.', urgent: true });
  });

  test('asks a person when a failed check cannot run again', () => {
    assertAction(decideFor({ checks: [...GREEN, { ...RED, url: 'https://example.com' }] }), 'move', /CI is red/);
  });

  test('does not ask to merge when a reviewer requested changes or GitHub does not know the state', () => {
    const merge = situation().merge;
    assertAction(decideFor({ merge: { ...merge, reviewDecision: 'CHANGES_REQUESTED' } }), 'move', /requested changes/);
    assertAction(decideFor({ merge: { ...merge, mergeable: 'UNKNOWN' } }), 'wait', /does not know yet/);
  });
});

test('Merge now asks a person with a ping about conflicts, before it looks at CI and the review', () => {
  const merge = { mergeable: 'CONFLICTING', reviewDecision: 'REVIEW_REQUIRED' } as const;
  for (const checks of [GREEN, [...GREEN, PENDING], [...GREEN, RED]]) {
    const action = decideFor({ merge, checks });
    assertAction(action, 'move', /has conflicts/);
    assert.ok(action.type === 'move' && action.to === 'needs-person' && action.urgent);
  }
  // Also when a new commit still has conflicts.
  assertAction(decideFor({ merge, prescreen: verdict({ headSha: COMMIT_B }) }), 'move', /has conflicts/);
});

describe('the saved verdict', () => {
  test('must be the phase of the card, unless a person moved it', () => {
    const prescreen = verdict({ verdict: 'close' });
    assertAction(decideFor({ prescreen }), 'move', /saved verdict is "close", but the card is in "merge-now"/);
    assert.equal(decideFor({ prescreen, movedByPerson: true }).type, 'ask-to-merge');
    assertAction(decideFor({ phase: 'close' }), 'move', /saved verdict is "merge-now", but the card is in "close"/);
  });

  test('must exist, also when a person moved the card', () => {
    for (const prescreen of [null, verdict({ verdict: null })]) assertAction(decideFor({ prescreen, movedByPerson: true }), 'move', /No verdict is saved/);
  });
});

test('Close closes the pull request of the verdict only', () => {
  assert.deepEqual(decideFor({ phase: 'close', prescreen: verdict({ verdict: 'close' }) }), { type: 'close' });
  assertAction(decideFor({ phase: 'close', prescreen: verdict({ verdict: 'close', headSha: COMMIT_B }) }), 'move', /new commit/);
});

test('a closed pull request and the other phases get no action', () => {
  const { pullRequest } = situation();
  assertAction(decideFor({ pullRequest: { ...pullRequest, state: 'closed' } }), 'wait', /is not open/);
  for (const phase of ['prescreen', 'merge-later', 'needs-person', 'done']) assert.equal(decideFor({ phase }).type, 'wait');
});

test('the board allows each move of the worker', () => {
  const phases = renovateBoard().phases;
  for (const key of Object.values(WORKER_PHASES)) assert.ok(phases.some(phase => phase.key === key), key);
  for (const from of [WORKER_PHASES.mergeNow, WORKER_PHASES.close]) {
    const next = phases.find(phase => phase.key === from)?.nextPhases ?? [];
    for (const to of [WORKER_PHASES.prescreen, WORKER_PHASES.needsPerson]) assert.ok(next.includes(to), `${from} to ${to}`);
  }
});

describe('the messages', () => {
  const pullRequest = { number: 5, url: 'https://github.com/x/y/pull/5', title: 'update <!channel> [security]', headSha: COMMIT_A };

  test('for Slack escape the text and ask for the approval only when it is missing', () => {
    assert.match(urgentMessage(pullRequest, 'CI is red: <!here>.'), /^Urgent: <https:\/\/github\.com\/x\/y\/pull\/5\|#5> update &lt;!channel&gt; \[security\]\n.*CI is red: &lt;!here&gt;\.$/);
    assert.match(mergeRequestMessage(pullRequest, false), /Please approve and merge it right away\. Commit: `aaaaaaa`$/);
    assert.match(mergeRequestMessage(pullRequest, true), /Please merge it right away\./);
  });

  test('for GitHub keep the text of the agent in a code block that it cannot close', () => {
    assert.equal(codeBlock('a'), '```text\na\n```');
    assert.equal(codeBlock('x\n````\n@team'), '`````text\nx\n````\n@team\n`````');
    assert.match(closeComment(verdict({ verdict: 'close', reason: 'Not affected.' })!), /gave the verdict "close":\n\n```text\nNot affected\.\n```/);
    // The reason is about another verdict.
    assert.doesNotMatch(closeComment(verdict({ verdict: 'merge-later', reason: 'Safe.' })!), /Safe/);
  });
});

describe('the sweep', () => {
  function card(change: Partial<RenovateCard> = {}): RenovateCard {
    return {
      id: 'card',
      orgId: 'org',
      factoryProjectId: 'project',
      revision: 3,
      board: 'renovate',
      stages: ['merge-now'],
      stageHistory: [{ stage: 'intake', by: 'factory-rule-dispatcher' }, { stage: 'prescreen', by: 'factory-rule-dispatcher' }, { stage: 'merge-now', by: 'agent:1' }],
      externalSource: { type: 'pull-request', url: 'https://github.com/opencrvs/opencrvs-core/pull/14580' },
      ...change,
    };
  }

  function setup(cards: RenovateCard[], options: { now?: () => number; dryRun?: boolean; slack?: boolean } = {}) {
    const github = new FakeRenovateGithub();
    github.checkList = GREEN;
    const store = new MemoryPrescreenStore();
    store.rows.set(14580, situation().prescreen!);
    /** Everything that the worker changes, in order. */
    const done: string[] = [];
    const queued = new Set<string>();
    const failures: { rerun?: Error; slack?: Error } = {};
    /** The cards in the database. The kept cards can be older. */
    const stored = { cards };
    const sweep = createRenovateSweep({
      config: RENOVATE_CONFIG,
      github,
      store,
      boardKey: 'renovate',
      startLabel: START_LABEL,
      dryRun: options.dryRun ?? false,
      now: options.now,
      cards: { projects: async () => [{ id: 'project', orgId: 'org' }], cards: async () => cards },
      storage: {
        get: async ({ id }) => stored.cards.find(entry => entry.id === id) ?? null,
        commitRuleEvaluation: async ({ ingress, decisions }) => {
          if (queued.has(ingress.identity)) return { status: 'replayed' };
          queued.add(ingress.identity);
          done.push(`move ${decisions[0]!.stage}`);
          return { status: 'committed' };
        },
      },
      postInSlack:
        options.slack === false
          ? null
          : async text => {
              if (failures.slack) throw failures.slack;
              done.push(`slack ${text}`);
            },
      writes: {
        addLabel: async (number, label) => void done.push(`add ${number} ${label}`),
        removeLabel: async (number, label) => void done.push(`remove ${number} ${label}`),
        rerunFailedJobs: async runId => {
          if (failures.rerun) throw failures.rerun;
          done.push(`rerun ${runId}`);
        },
        close: async number => void done.push(`close ${number}`),
        comment: async (number, body) => void done.push(`comment ${number} ${body}`),
      },
    });
    return { github, store, sweep, done, failures, stored };
  }

  const INTAKE = { stages: ['intake'], stageHistory: [{ stage: 'intake', by: 'factory-rule-dispatcher' }] };

  test('asks to merge one time for each commit, and never merges', async () => {
    const { sweep, done, store } = setup([card()]);
    await sweep();
    await sweep();
    assert.equal(done.length, 1);
    assert.match(done[0]!, /^slack Urgent: .*#14580.*\n.*Please merge it right away/);
    assert.ok(store.rows.get(14580)?.mergeAskedAt);
  });

  test('asks again when Slack did not take the message', async () => {
    const { sweep, done, failures } = setup([card()]);
    failures.slack = new Error('ratelimited');
    await sweep();
    assert.deepEqual(done, []);
    failures.slack = undefined;
    await sweep();
    assert.equal(done.length, 1);
  });

  test('adds the label, runs the jobs again, and closes with a comment', async () => {
    const intake = setup([card(INTAKE)]);
    await intake.sweep();
    assert.deepEqual(intake.done, ['add 14580 factory:start']);

    const red = setup([card()]);
    red.github.checkList = [...GREEN, RED];
    await red.sweep();
    assert.deepEqual(red.done, ['rerun 7']);

    const close = setup([card({ stages: ['close'] })]);
    close.store.rows.set(14580, verdict({ verdict: 'close', reason: 'Not affected.' })!);
    await close.sweep();
    assert.equal(close.done[0], 'close 14580');
    assert.match(close.done[1]!, /^comment 14580 .*Not affected\./s);
  });

  test('moves the card and posts one time, also while the move waits in the queue', async () => {
    const { github, sweep, done } = setup([card()]);
    github.merge = { mergeable: 'CONFLICTING', reviewDecision: null };
    await sweep();
    await sweep();
    assert.equal(done.length, 2);
    assert.equal(done[0], 'move needs-person');
    assert.match(done[1]!, /^slack Urgent: .*has conflicts/s);
  });

  test('asks a person when GitHub does not let the app run the jobs again, and tries again after another error', async () => {
    for (const [status, expected] of [[403, ['move needs-person', 'slack']], [502, []]] as const) {
      const { github, sweep, done, failures } = setup([card()]);
      github.checkList = [...GREEN, RED];
      failures.rerun = Object.assign(new Error('refused'), { status });
      await sweep();
      assert.deepEqual(done.map(entry => entry.replace(/^slack .*/s, 'slack')), expected);
    }
  });

  test('changes nothing in dry run, or when the card left the phase', async () => {
    const dry = setup([card()], { dryRun: true });
    assert.deepEqual(await dry.sweep(), ['#14580: ask in Slack to merge it']);
    assert.deepEqual(dry.done, []);
    assert.equal(dry.store.rows.get(14580)?.mergeAskedAt, null);

    const old = setup([card()]);
    old.stored.cards = [card({ stages: ['done'] })];
    await old.sweep();
    assert.deepEqual(old.done, []);
  });

  test('moves the card also when Slack is off', async () => {
    const { github, sweep, done } = setup([card()], { slack: false });
    github.merge = { mergeable: 'CONFLICTING', reviewDecision: null };
    await sweep();
    assert.deepEqual(done, ['move needs-person']);
  });

  test('logs a decision one time, and again after it changed', async () => {
    const { github, sweep } = setup([card()], { dryRun: true });
    assert.deepEqual(await sweep(), ['#14580: ask in Slack to merge it']);
    assert.deepEqual(await sweep(), []);
    github.pull.headSha = COMMIT_B;
    assert.match((await sweep())[0] ?? '', /move the card to prescreen/);
  });

  test('reads the attempts of the failed runs, and leaves out the prescreen workflow', async () => {
    const { github, sweep } = setup([card()], { dryRun: true });
    github.checkList = [...GREEN, { ...RED, workflow: 'Renovate security prescreen' }];
    assert.match((await sweep())[0] ?? '', /ask in Slack/);
    github.checkList = [...GREEN, RED];
    assert.match((await sweep())[0] ?? '', /run the failed jobs again of the runs 7/);
    github.attempts.set(7, 2);
    assert.match((await sweep())[0] ?? '', /move the card to needs-person/);
  });

  test('counts the wait from the first look with the label, and again after the label or the card was gone', async () => {
    let time = 0;
    const inIntake = card(INTAKE);
    const cards = [inIntake];
    const { github, sweep, done } = setup(cards, { now: () => time });
    const labels = ['Security', START_LABEL];
    const look = async (minutes: number) => {
      time += minutes * 60_000;
      return (await sweep()).join();
    };
    github.pull.labels = labels;
    assert.match(await look(0), /has the label factory:start/);
    assert.equal(await look(5), '');
    assert.match(await look(5), /remove the label factory:start and add it again/);
    assert.deepEqual(done, ['remove 14580 factory:start', 'add 14580 factory:start']);
    // The wait starts again after the label.
    assert.match(await look(5), /has the label factory:start/);
    assert.equal(done.length, 2);

    github.pull.labels = ['Security'];
    assert.match(await look(5), /add the label/);
    github.pull.labels = labels;
    assert.match(await look(5), /has the label factory:start/);

    cards.length = 0;
    await look(20);
    cards.push(inIntake);
    assert.match(await look(0), /has the label factory:start/);
  });

  test('knows a person from the last move', async () => {
    const byPerson = card({ stageHistory: [{ stage: 'merge-later', by: 'agent:1' }, { stage: 'merge-now', by: 'user_01ABCDEFGHJKMNPQRSTVWXYZ01' }] });
    for (const [entry, expected] of [[byPerson, /ask in Slack/], [card(), /move the card to needs-person/]] as const) {
      const { store, sweep } = setup([entry], { dryRun: true });
      store.rows.set(14580, verdict({ verdict: 'merge-later' })!);
      assert.match((await sweep())[0] ?? '', expected);
    }
  });

  test('reads no pull request for the other cards', async () => {
    const { github, sweep } = setup([
      card({ board: 'automations' }),
      card({ stages: ['merge-later'] }),
      card({ externalSource: { type: 'issue', url: 'https://github.com/opencrvs/opencrvs-core/issues/1' } }),
      card({ externalSource: { type: 'pull-request', url: 'https://github.com/opencrvs/infrastructure/pull/1' } }),
    ]);
    assert.deepEqual(await sweep(), []);
    assert.deepEqual(github.reads, []);
  });

  test('goes on after a card that it cannot read', async () => {
    const { github, sweep } = setup([card({ id: 'broken', externalSource: { type: 'pull-request', url: 'https://github.com/opencrvs/opencrvs-core/pull/1' } }), card()]);
    const read = github.pullRequest.bind(github);
    github.pullRequest = async number => {
      if (number === 1) throw new Error('rate limit');
      return read(number);
    };
    assert.equal((await sweep()).length, 1);
  });
});
