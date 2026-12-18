import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { HOTFIX_BOARD_KEY, HOTFIX_PHASES } from '../boards/hotfix.ts';
import type { HotfixRulesOptions } from './rules.ts';
import { issueRefOf } from './security.ts';
import type { HotfixStatus, PullState } from './status.ts';
import { sweepHotfixCards, type SweepCard, type SweepEvaluation, type SweepStorage } from './sweep.ts';
import { CONFIG, pull, SECURITY } from './test-support.ts';

const SECURITY_ISSUE = 'https://github.com/opencrvs/security/issues/143';

/** A security card #143 with its two forward-merge pull requests in the embargo repository. */
function securityStatus(forward: [PullState, PullState], stage: HotfixStatus['stage']): HotfixStatus {
  const targets = [
    { target: '2.1.x', base: 'release/2.1.x', head: 'hotfix/143-into-21x' },
    { target: 'develop', base: 'develop', head: 'hotfix/143-into-develop' },
  ];
  return {
    issue: 143,
    line: '2.0.x',
    security: true,
    embargo: true,
    codeRepository: 'opencrvs/opencrvs-embargo',
    disclosure: { started: false, targets: [] },
    original: {
      target: '2.0.x',
      base: 'release/2.0.x',
      head: 'hotfix/143-20x',
      pullRequest: pull({ number: 69, base: 'release/2.0.x', head: 'hotfix/143-20x', state: 'merged' }),
      skipped: null,
      cherryPick: null,
    },
    forward: targets.map((target, index) => ({ ...target, pullRequest: pull({ number: 70 + index, base: target.base, head: target.head, state: forward[index]! }), skipped: null })),
    stage,
  };
}

function card(overrides: Partial<SweepCard> = {}): SweepCard {
  return {
    id: 'card-143',
    orgId: 'org',
    factoryProjectId: 'project',
    board: HOTFIX_BOARD_KEY,
    stages: [HOTFIX_PHASES.merging],
    revision: 16,
    externalSource: { type: 'issue', url: SECURITY_ISSUE },
    ...overrides,
  };
}

/** The kept cards, and the stored cards that the sweep reads before it writes. */
function fakes(kept: SweepCard[], stored: SweepCard[] = kept) {
  const commits: SweepEvaluation[] = [];
  const storage: SweepStorage = {
    async get({ id }) {
      return stored.find(entry => entry.id === id) ?? null;
    },
    async commitRuleEvaluation(input) {
      commits.push(input);
      return { status: 'committed' };
    },
  };
  return {
    commits,
    deps: (status: HotfixRulesOptions['status'], enabled = true) => ({
      cards: { projects: async () => [{ id: 'project', orgId: 'org' }], cards: async () => kept },
      storage,
      rules: {
        boardKey: HOTFIX_BOARD_KEY,
        phases: HOTFIX_PHASES,
        issueOf: (item: { url: string | null } | undefined) => issueRefOf(item?.url ?? undefined, CONFIG, SECURITY),
        status,
        enabled: () => enabled,
      },
      now: () => new Date('2026-12-18T10:00:00Z'),
    }),
  };
}

describe('sweepHotfixCards', () => {
  test('moves a security card in Waiting for merges to Waiting for disclosure when no merge event reached it', async () => {
    const { commits, deps } = fakes([card()]);
    const moves = await sweepHotfixCards(deps(async () => securityStatus(['merged', 'merged'], 'disclosure-wait')));
    assert.deepEqual(moves, ['Moved the card of issue #143 to disclosure']);
    assert.equal(commits.length, 1);
    const commit = commits[0]!;
    assert.equal(commit.workItemId, 'card-143');
    assert.equal(commit.expectedRevision, 16);
    assert.deepEqual(commit.actor, { type: 'system', id: 'hotfix-sweep' });
    assert.equal(commit.ingress.identity, 'hotfix-sweep:card-143:16:disclosure');
    assert.deepEqual(commit.decisions[0], {
      type: 'transition',
      idempotencyKey: 'hotfix-sweep:card-143:16:disclosure',
      board: HOTFIX_BOARD_KEY,
      stage: HOTFIX_PHASES.disclosureWait,
      message: {
        text: 'Every pull request of the security fix in opencrvs/opencrvs-embargo is merged. When people are ready to release, a person moves the card to Disclose, and the factory opens the public pull requests.',
      },
    });
  });

  test('sends the card to a person when a pull request was closed without a merge', async () => {
    const { commits, deps } = fakes([card()]);
    await sweepHotfixCards(deps(async () => securityStatus(['merged', 'closed'], 'closed-unmerged')));
    assert.equal(commits[0]?.decisions[0]?.stage, HOTFIX_PHASES.needsPerson);
  });

  test('moves nothing while a pull request is open', async () => {
    const { commits, deps } = fakes([card()]);
    assert.deepEqual(await sweepHotfixCards(deps(async () => securityStatus(['merged', 'open'], 'forward-open'))), []);
    assert.equal(commits.length, 0);
  });

  test('reads only the cards in Waiting for merges on the hotfix board', async () => {
    const kept = [
      card({ id: 'a', stages: [HOTFIX_PHASES.forwardMerge] }),
      card({ id: 'b', stages: [HOTFIX_PHASES.disclosureWait] }),
      card({ id: 'c', stages: [HOTFIX_PHASES.needsPerson] }),
      card({ id: 'd', board: 'work' }),
      card({ id: 'e', externalSource: { type: 'issue', url: 'https://github.com/opencrvs/other/issues/1' } }),
    ];
    let reads = 0;
    const { commits, deps } = fakes(kept);
    await sweepHotfixCards(
      deps(async () => {
        reads++;
        return securityStatus(['merged', 'merged'], 'disclosure-wait');
      }),
    );
    assert.equal(reads, 0);
    assert.equal(commits.length, 0);
  });

  test('does not move a card that moved after Factory kept it', async () => {
    const { commits, deps } = fakes([card()], [card({ stages: [HOTFIX_PHASES.disclosureWait], revision: 17 })]);
    await sweepHotfixCards(deps(async () => securityStatus(['merged', 'merged'], 'disclosure-wait')));
    assert.equal(commits.length, 0);
  });

  test('uses the revision of the stored card, not of the kept card', async () => {
    const { commits, deps } = fakes([card()], [card({ revision: 18 })]);
    await sweepHotfixCards(deps(async () => securityStatus(['merged', 'merged'], 'disclosure-wait')));
    assert.equal(commits[0]?.expectedRevision, 18);
  });

  test('does nothing while the hotfix configuration is not checked, and keeps going when GitHub fails for one card', async () => {
    const off = fakes([card()]);
    assert.deepEqual(await sweepHotfixCards(off.deps(async () => securityStatus(['merged', 'merged'], 'disclosure-wait'), false)), []);
    assert.equal(off.commits.length, 0);

    const { commits, deps } = fakes([card({ id: 'a', externalSource: { type: 'issue', url: 'https://github.com/opencrvs/security/issues/1' } }), card({ id: 'b' })]);
    await sweepHotfixCards(
      deps(async issue => {
        if (issue.number === 1) throw new Error('GitHub is down');
        return securityStatus(['merged', 'merged'], 'disclosure-wait');
      }),
    );
    assert.deepEqual(
      commits.map(commit => commit.workItemId),
      ['b'],
    );
  });
});
