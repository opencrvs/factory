import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { HOTFIX_BOARD_KEY, HOTFIX_PHASES } from '../boards/hotfix.ts';
import { hotfixGithubRules, hotfixMove, issueOfCard, type HotfixRulesOptions } from './rules.ts';
import type { HotfixStatus, PullState, TargetStatus } from './status.ts';
import { pull } from './test-support.ts';

const PHASES = HOTFIX_PHASES;

function status(original: PullState | null, forward: Array<PullState | null | 'skipped'>, stage: HotfixStatus['stage']): HotfixStatus {
  const targets = [
    { target: '2.1.x', base: 'release/2.1.x', head: 'hotfix/1-into-21x' },
    { target: 'develop', base: 'develop', head: 'hotfix/1-into-develop' },
  ];
  return {
    issue: 1,
    line: '2.0.x',
    security: false,
    original: {
      target: '2.0.x',
      base: 'release/2.0.x',
      head: 'hotfix/1-20x',
      pullRequest: original ? pull({ number: 10, base: 'release/2.0.x', head: 'hotfix/1-20x', state: original }) : null,
      skipped: null,
      cherryPick: null,
    },
    forward: forward.map(
      (state, index): TargetStatus => ({
        ...targets[index]!,
        pullRequest: state && state !== 'skipped' ? pull({ number: 11 + index, base: targets[index]!.base, head: targets[index]!.head, state }) : null,
        skipped: state === 'skipped' ? 'The fix is not needed there.' : null,
      }),
    ),
    stage,
  };
}

describe('hotfixMove', () => {
  test('sends the card to Forward merge when the original pull request merges', () => {
    const move = hotfixMove(status('merged', [null, null], 'forward-missing'), 10, 'pr-review', PHASES);
    assert.equal(move?.stage, 'forward-merge');
    // GitHub sends the event again while the card waits for merges: the card stays.
    assert.equal(hotfixMove(status('merged', ['open', 'open'], 'forward-open'), 10, 'merging', PHASES), null);
  });

  test('keeps the card in Waiting for merges until the last pull request merges, the one into develop too', () => {
    assert.equal(hotfixMove(status('merged', ['merged', 'open'], 'forward-open'), 11, 'merging', PHASES), null);
    assert.equal(hotfixMove(status('merged', ['open', 'merged'], 'forward-open'), 12, 'merging', PHASES), null);
    assert.equal(hotfixMove(status('merged', ['merged', 'merged'], 'all-merged'), 12, 'merging', PHASES)?.stage, 'done');
  });

  test('sends the card to a person when a pull request is closed without a merge, and not to Done later', () => {
    const closed = hotfixMove(status('merged', ['closed', 'open'], 'closed-unmerged'), 11, 'merging', PHASES);
    assert.equal(closed?.stage, 'needs-person');
    assert.match(closed!.text, /#11 into release\/2.1.x was closed without a merge/);
    // The other pull request merges later: the card stays with the person.
    assert.equal(hotfixMove(status('merged', ['closed', 'merged'], 'closed-unmerged'), 12, 'needs-person', PHASES), null);
    // The original pull request closed in Review goes to a person too, not back to Intake.
    assert.equal(hotfixMove(status('closed', [null, null], 'closed-unmerged'), 10, 'pr-review', PHASES)?.stage, 'needs-person');
  });

  test('asks a person to confirm a skipped target before Done', () => {
    const move = hotfixMove(status('merged', ['merged', 'skipped'], 'confirm-skip'), 11, 'merging', PHASES);
    assert.equal(move?.stage, 'needs-person');
    assert.match(move!.text, /develop \(The fix is not needed there.\)/);
  });

  test('does not move a card in Forward merge, Done or Canceled', () => {
    for (const phase of ['forward-merge', 'done', 'canceled', undefined]) {
      assert.equal(hotfixMove(status('merged', ['merged', 'merged'], 'all-merged'), 12, phase, PHASES), null, phase);
    }
  });
});

describe('issueOfCard', () => {
  test('reads the issue of a card in the repository of the release lines', () => {
    assert.equal(issueOfCard({ url: 'https://github.com/opencrvs/opencrvs-core/issues/14194' }, 'opencrvs/opencrvs-core'), 14194);
    assert.equal(issueOfCard({ url: 'https://github.com/opencrvs/other/issues/1' }, 'opencrvs/opencrvs-core'), null);
    assert.equal(issueOfCard({ url: 'https://github.com/opencrvs/opencrvs-core/pull/1' }, 'opencrvs/opencrvs-core'), null);
    assert.equal(issueOfCard(undefined, 'opencrvs/opencrvs-core'), null);
  });
});

type Rule = NonNullable<ReturnType<typeof hotfixGithubRules>['pullRequestMerged']>;
type Context = Parameters<Rule>[0];

function context(overrides: { board: string; stages: string[]; headBranch: string; number: number; merged?: boolean }): Context {
  return {
    tenant: { orgId: 'org', projectId: 'project' },
    actor: { type: 'github', login: 'riku', trusted: true, factoryAuthored: false },
    ingress: { id: 'delivery-1' },
    cause: 'github',
    causalChain: [],
    configVersion: 'test',
    event: 'pullRequestMerged',
    deliveryId: 'delivery-1',
    factory: { createdAt: '2026-01-01T00:00:00Z' },
    repository: { id: 1, fullName: 'opencrvs/opencrvs-core' },
    board: overrides.board,
    item: { url: 'https://github.com/opencrvs/opencrvs-core/issues/1', stages: overrides.stages } as unknown as Context['item'],
    pullRequest: {
      number: overrides.number,
      title: 'Fix',
      url: 'https://github.com/opencrvs/opencrvs-core/pull/1',
      state: 'closed',
      draft: false,
      merged: overrides.merged ?? true,
      factoryAuthored: true,
      headBranch: overrides.headBranch,
      baseBranch: 'release/2.0.x',
    },
  } as unknown as Context;
}

describe('hotfixGithubRules', () => {
  const options = (read: HotfixRulesOptions['status']): HotfixRulesOptions => ({
    boardKey: HOTFIX_BOARD_KEY,
    repository: 'opencrvs/opencrvs-core',
    phases: PHASES,
    status: read,
  });

  test('move a hotfix card to Done with a transition when the last pull request merges', async () => {
    const rules = hotfixGithubRules(options(async () => status('merged', ['merged', 'merged'], 'all-merged')));
    const decision = await rules.pullRequestMerged!(context({ board: 'hotfix', stages: ['merging'], headBranch: 'hotfix/1-into-develop', number: 12 }));
    assert.deepEqual(decision, {
      type: 'transition',
      idempotencyKey: 'delivery-1:hotfix-done',
      board: 'hotfix',
      stage: 'done',
      message: { text: 'Every pull request of the hotfix is merged, the one into develop too.' },
    });
  });

  test('keep the card where it is while a pull request is open, and for a pull request that is not a hotfix branch of the issue', async () => {
    let reads = 0;
    const rules = hotfixGithubRules(
      options(async () => {
        reads++;
        return status('merged', ['merged', 'open'], 'forward-open');
      }),
    );
    assert.equal(await rules.pullRequestMerged!(context({ board: 'hotfix', stages: ['merging'], headBranch: 'hotfix/1-into-21x', number: 11 })), undefined);
    assert.equal(await rules.pullRequestMerged!(context({ board: 'hotfix', stages: ['merging'], headBranch: 'hotfix/2-into-21x', number: 50 })), undefined);
    assert.equal(await rules.pullRequestClosed!(context({ board: 'hotfix', stages: ['merging'], headBranch: 'someone/branch', number: 51, merged: false })), undefined);
    assert.equal(reads, 1);
  });

  test('keep the card where it is when GitHub cannot be read', async () => {
    const rules = hotfixGithubRules(
      options(async () => {
        throw new Error('Bad credentials');
      }),
    );
    assert.equal(await rules.pullRequestMerged!(context({ board: 'hotfix', stages: ['merging'], headBranch: 'hotfix/1-into-21x', number: 11 })), undefined);
  });

  test('leave the cards of other boards to the other rules of the deployment, or to the defaults of Factory', async () => {
    let read = false;
    const hotfixOnly = options(async () => {
      read = true;
      return status('merged', ['merged', 'merged'], 'all-merged');
    });
    const withOther = hotfixGithubRules(hotfixOnly, {
      pullRequestMerged: async () => ({ type: 'notify', idempotencyKey: 'other', title: 'other rule' }),
      pullRequestCommentCreated: null,
    });
    assert.deepEqual(await withOther.pullRequestMerged!(context({ board: 'work', stages: ['pr-review'], headBranch: 'hotfix/1-20x', number: 10 })), {
      type: 'notify',
      idempotencyKey: 'other',
      title: 'other rule',
    });
    assert.equal(withOther.pullRequestCommentCreated, null);
    assert.equal(read, false);
    // Without other rules, Factory's default rule decides: a Work card without a pull request review flow gets nothing.
    const defaults = hotfixGithubRules(hotfixOnly);
    assert.equal(await defaults.pullRequestMerged!(context({ board: 'work', stages: ['pr-review'], headBranch: 'feature', number: 10 })), undefined);
    assert.equal(read, false);
  });
});
