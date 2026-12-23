import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { HOTFIX_BOARD_KEY, HOTFIX_PHASES } from '../boards/hotfix.ts';
import { hotfixGithubRules, hotfixMove, ownsPullRequest, syncMove, type EventPullRequest, type HotfixRulesOptions } from './rules.ts';
import { issueRefOf } from './security.ts';
import type { HotfixStatus, PullState, TargetStatus } from './status.ts';
import { CONFIG, pull, SECURITY } from './test-support.ts';

const PHASES = HOTFIX_PHASES;

/** A pull request event in the repository of the release lines. */
const ev = (number: number, head = '', repository = 'opencrvs/opencrvs-core'): EventPullRequest => ({ number, repository, head });

function status(original: PullState | null, forward: Array<PullState | null | 'skipped'>, stage: HotfixStatus['stage']): HotfixStatus {
  const targets = [
    { target: '2.1.x', base: 'release/2.1.x', head: 'hotfix/1-into-21x' },
    { target: 'develop', base: 'develop', head: 'hotfix/1-into-develop' },
  ];
  return {
    issue: 1,
    line: '2.0.x',
    security: false,
    embargo: false,
    codeRepository: 'opencrvs/opencrvs-core',
    disclosure: null,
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
    const move = hotfixMove(status('merged', [null, null], 'forward-missing'), ev(10), 'pr-review', PHASES);
    assert.equal(move?.stage, 'forward-merge');
    // GitHub sends the event again while the card waits for merges: the card stays.
    assert.equal(hotfixMove(status('merged', ['open', 'open'], 'forward-open'), ev(10), 'merging', PHASES), null);
  });

  test('keeps the card in Waiting for merges until the last pull request merges, the one into develop too', () => {
    assert.equal(hotfixMove(status('merged', ['merged', 'open'], 'forward-open'), ev(11), 'merging', PHASES), null);
    assert.equal(hotfixMove(status('merged', ['open', 'merged'], 'forward-open'), ev(12), 'merging', PHASES), null);
    assert.equal(hotfixMove(status('merged', ['merged', 'merged'], 'all-merged'), ev(12), 'merging', PHASES)?.stage, 'done');
  });

  test('sends the card to a person when a pull request is closed without a merge, and not to Done later', () => {
    const closed = hotfixMove(status('merged', ['closed', 'open'], 'closed-unmerged'), ev(11), 'merging', PHASES);
    assert.equal(closed?.stage, 'needs-person');
    assert.match(closed!.text, /#11 into release\/2.1.x was closed without a merge/);
    // The other pull request merges later: the card stays with the person.
    assert.equal(hotfixMove(status('merged', ['closed', 'merged'], 'closed-unmerged'), ev(12), 'needs-person', PHASES), null);
    // The original pull request closed in Review goes to a person too, not back to Intake.
    assert.equal(hotfixMove(status('closed', [null, null], 'closed-unmerged'), ev(10), 'pr-review', PHASES)?.stage, 'needs-person');
  });

  test('asks a person to confirm a skipped target before Done', () => {
    const move = hotfixMove(status('merged', ['merged', 'skipped'], 'confirm-skip'), ev(11), 'merging', PHASES);
    assert.equal(move?.stage, 'needs-person');
    assert.match(move!.text, /develop \(The fix is not needed there.\)/);
  });

  test('does not move a card in Forward merge, Done or Canceled', () => {
    for (const phase of ['forward-merge', 'done', 'canceled', undefined]) {
      assert.equal(hotfixMove(status('merged', ['merged', 'merged'], 'all-merged'), ev(12), phase, PHASES), null, phase);
    }
  });
});

const EMBARGO = 'opencrvs/opencrvs-embargo';
const CORE = 'opencrvs/opencrvs-core';

/** The status of a security card #1: the pull requests in the embargo repository, and the public pull requests of the disclosure. */
function securityStatus(
  forward: Array<PullState | null>,
  disclosure: { started: boolean; states: Array<PullState | null> },
  stage: HotfixStatus['stage'],
): HotfixStatus {
  const embargo = status('merged', forward, stage);
  const targets = [
    { target: '2.0.x', base: 'release/2.0.x', head: 'security/1-20x' },
    { target: '2.1.x', base: 'release/2.1.x', head: 'security/1-21x' },
    { target: 'develop', base: 'develop', head: 'security/1-develop' },
  ];
  return {
    ...embargo,
    security: true,
    embargo: true,
    codeRepository: EMBARGO,
    disclosure: {
      started: disclosure.started,
      targets: targets.map((target, index) => ({
        ...target,
        repository: CORE,
        patch: false,
        pullRequest: disclosure.states[index] ? pull({ number: 30 + index, base: target.base, head: target.head, state: disclosure.states[index]! }) : null,
      })),
    },
  };
}

describe('hotfixMove for a security card', () => {
  test('sends the card to Forward merge when the original pull request merges in the embargo repository', () => {
    const waiting = securityStatus([null, null], { started: false, states: [null, null, null] }, 'forward-missing');
    assert.equal(hotfixMove(waiting, ev(10, 'hotfix/1-20x', EMBARGO), 'pr-review', PHASES)?.stage, 'forward-merge');
    // A pull request with the same number in another repository is not the original pull request.
    assert.equal(hotfixMove(waiting, ev(10, 'security/1-20x', CORE), 'pr-review', PHASES), null);
  });

  test('sends the card to Waiting for disclosure, not to Done, when the last pull request in the embargo repository merges', () => {
    const merged = securityStatus(['merged', 'merged'], { started: false, states: [null, null, null] }, 'disclosure-wait');
    const move = hotfixMove(merged, ev(12, 'hotfix/1-into-develop', EMBARGO), 'merging', PHASES);
    assert.equal(move?.stage, 'disclosure');
    assert.match(move!.text, /a person moves the card to Disclose/);
    assert.equal(hotfixMove(merged, ev(12, 'hotfix/1-into-develop', EMBARGO), 'disclosure', PHASES), null);
  });

  test('keeps the card in Waiting for merges until every public pull request merges, then sends it to Done', () => {
    const open = securityStatus(['merged', 'merged'], { started: true, states: ['merged', 'open', 'open'] }, 'disclosure-open');
    assert.equal(hotfixMove(open, ev(30, 'security/1-20x', CORE), 'merging', PHASES), null);
    const done = hotfixMove(securityStatus(['merged', 'merged'], { started: true, states: ['merged', 'merged', 'merged'] }, 'all-merged'), ev(32, 'security/1-develop', CORE), 'merging', PHASES);
    assert.equal(done?.stage, 'done');
    assert.match(done!.text, /publish the security advisory/);
  });

  test('sends the card to a person when a public pull request is closed without a merge', () => {
    const closed = securityStatus(['merged', 'merged'], { started: true, states: ['merged', 'closed', 'open'] }, 'closed-unmerged');
    const move = hotfixMove(closed, ev(31, 'security/1-21x', CORE), 'merging', PHASES);
    assert.equal(move?.stage, 'needs-person');
    assert.match(move!.text, /opencrvs\/opencrvs-core#31 into release\/2.1.x/);
  });

  test('does not move a card in Disclose: the agent reports its outcome', () => {
    const done = securityStatus(['merged', 'merged'], { started: true, states: ['merged', 'merged', 'merged'] }, 'all-merged');
    assert.equal(hotfixMove(done, ev(32, 'security/1-develop', CORE), 'disclose', PHASES), null);
  });
});

describe('syncMove', () => {
  const sync = { number: 75, repository: EMBARGO, head: 'sync/1-develop-81456526', base: 'develop' };

  test('sends a card in Needs a person back to Forward merge, or to Building before the original pull request merged', () => {
    const forward = syncMove(securityStatus([null, null], { started: false, states: [null, null, null] }, 'forward-missing'), sync, 'needs-person', PHASES);
    assert.equal(forward?.stage, 'forward-merge');
    assert.match(forward!.text, /sync pull request opencrvs\/opencrvs-embargo#75 merged, so develop in opencrvs\/opencrvs-embargo has the head of the public develop/);
    const building = { ...securityStatus([null, null], { started: false, states: [null, null, null] }, 'building') };
    building.original = { ...building.original, pullRequest: null };
    assert.equal(syncMove(building, { ...sync, base: 'release/2.0.x' }, 'needs-person', PHASES)?.stage, 'execute');
  });

  test('does not move a card that a person moved on already', () => {
    const merged = securityStatus([null, null], { started: false, states: [null, null, null] }, 'forward-missing');
    for (const phase of ['forward-merge', 'merging', 'done', undefined]) assert.equal(syncMove(merged, sync, phase, PHASES), null, phase);
  });
});

describe('ownsPullRequest', () => {
  test('takes only the branches of the targets, each in its own repository', () => {
    const security = securityStatus(['merged', 'merged'], { started: true, states: [null, null, null] }, 'disclosure-open');
    assert.ok(ownsPullRequest(security, ev(10, 'hotfix/1-20x', EMBARGO)));
    assert.ok(!ownsPullRequest(security, ev(10, 'hotfix/1-20x', CORE)));
    assert.ok(ownsPullRequest(security, ev(30, 'security/1-20x', CORE)));
    assert.ok(!ownsPullRequest(security, ev(30, 'security/1-20x', EMBARGO)));
    assert.ok(!ownsPullRequest(security, ev(40, 'security/2-20x', CORE)));
  });
});

describe('issueRefOf', () => {
  test('reads the issue of a card in the repository of the release lines, and in the security repository only in the security mode', () => {
    assert.deepEqual(issueRefOf('https://github.com/opencrvs/opencrvs-core/issues/14194', CONFIG, null), { number: 14194, security: false });
    assert.equal(issueRefOf('https://github.com/opencrvs/other/issues/1', CONFIG, SECURITY), null);
    assert.equal(issueRefOf('https://github.com/opencrvs/opencrvs-core/pull/1', CONFIG, SECURITY), null);
    assert.equal(issueRefOf(undefined, CONFIG, SECURITY), null);
    assert.equal(issueRefOf('https://github.com/opencrvs/security/issues/137', CONFIG, null), null);
    assert.deepEqual(issueRefOf('https://github.com/OpenCRVS/Security/issues/137', CONFIG, SECURITY), { number: 137, security: true });
  });
});

type Rule = NonNullable<ReturnType<typeof hotfixGithubRules>['pullRequestMerged']>;
type Context = Parameters<Rule>[0];

function context(overrides: {
  board: string;
  stages: string[];
  headBranch: string;
  number: number;
  merged?: boolean;
  repository?: string;
  url?: string;
  /** An opened pull request, in the first evaluation of Factory, which files the pull request. */
  intake?: boolean;
  factoryAuthored?: boolean;
  baseBranch?: string;
}): Context {
  const repository = overrides.repository ?? 'opencrvs/opencrvs-core';
  return {
    tenant: { orgId: 'org', projectId: 'project' },
    actor: { type: 'github', login: 'riku', trusted: true, factoryAuthored: false },
    ingress: { id: 'delivery-1' },
    cause: 'github',
    causalChain: [],
    configVersion: 'test',
    event: overrides.intake ? 'pullRequestOpened' : 'pullRequestMerged',
    deliveryId: 'delivery-1',
    factory: { createdAt: '2026-01-01T00:00:00Z' },
    repository: { id: 1, fullName: repository },
    board: overrides.board,
    item: { id: 'card-1', url: overrides.url ?? 'https://github.com/opencrvs/opencrvs-core/issues/1', stages: overrides.stages } as unknown as Context['item'],
    ...(overrides.intake ? { pullRequestIntake: true, intake: { board: 'work', initialPhase: 'intake' } } : {}),
    pullRequest: {
      number: overrides.number,
      title: 'Fix',
      url: `https://github.com/${repository}/pull/${overrides.number}`,
      state: overrides.intake ? 'open' : 'closed',
      draft: false,
      merged: overrides.intake ? false : (overrides.merged ?? true),
      factoryAuthored: overrides.factoryAuthored ?? true,
      headBranch: overrides.headBranch,
      baseBranch: overrides.baseBranch ?? 'release/2.0.x',
      createdAt: '2026-12-17T07:00:00Z',
    },
  } as unknown as Context;
}

const SECURITY_ISSUE = 'https://github.com/opencrvs/security/issues/1';

/** The pull request card that Factory's default rule files for an opened pull request in `repository`. */
function filedPullRequest(number: number, repository = EMBARGO) {
  return {
    type: 'upsertLinkedWorkItem',
    idempotencyKey: 'delivery-1:pull-request-intake',
    board: 'work',
    source: 'github-pr',
    sourceKey: `github:1:pull-request:${number}`,
    title: 'Fix',
    url: `https://github.com/${repository}/pull/${number}`,
    stage: 'intake',
  };
}

describe('hotfixGithubRules', () => {
  const options = (read: HotfixRulesOptions['status']): HotfixRulesOptions => ({
    boardKey: HOTFIX_BOARD_KEY,
    phases: PHASES,
    issueOf: item => issueRefOf(item?.url, CONFIG, SECURITY),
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

  test('move a security card to Waiting for disclosure when its last pull request in the embargo repository merges', async () => {
    let read: unknown;
    const rules = hotfixGithubRules(
      options(async issue => {
        read = issue;
        return securityStatus(['merged', 'merged'], { started: false, states: [null, null, null] }, 'disclosure-wait');
      }),
    );
    const decision = await rules.pullRequestMerged!(
      context({ board: 'hotfix', stages: ['merging'], headBranch: 'hotfix/1-into-develop', number: 12, repository: EMBARGO, url: 'https://github.com/opencrvs/security/issues/1' }),
    );
    assert.deepEqual(read, { number: 1, security: true });
    assert.equal((decision as { stage?: string } | undefined)?.stage, 'disclosure');
    // The same branch in the public repository is not a branch of the security card.
    assert.equal(
      await rules.pullRequestMerged!(context({ board: 'hotfix', stages: ['merging'], headBranch: 'hotfix/1-into-develop', number: 12, repository: CORE, url: 'https://github.com/opencrvs/security/issues/1' })),
      undefined,
    );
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

  /** The fields of a decision that `filedPullRequest()` gives. */
  function filed(decision: unknown) {
    const { type, idempotencyKey, board, source, sourceKey, title, url, stage } = decision as Record<string, unknown>;
    return { type, idempotencyKey, board, source, sourceKey, title, url, stage };
  }

  const embargoStatus = () => securityStatus([null, null], { started: false, states: [null, null, null] }, 'original-open');

  test('attach the pull requests of a security card to the card, so that the card can enter Review', async () => {
    let read: unknown;
    const rules = hotfixGithubRules(
      options(async issue => {
        read = issue;
        return embargoStatus();
      }),
    );
    // Factory's default rule files the pull request on a card of its own on the Main board. The rule attaches it to the security card.
    const original = await rules.pullRequestOpened!(context({ board: 'hotfix', stages: ['execute'], headBranch: 'hotfix/1-20x', number: 67, repository: EMBARGO, url: SECURITY_ISSUE, intake: true }));
    assert.deepEqual(read, { number: 1, security: true });
    assert.deepEqual((original as { attachTo?: unknown }).attachTo, { workItemId: 'card-1' });
    assert.deepEqual(filed(original), filedPullRequest(67));
    // The forward-merge pull requests in the embargo repository, and the public pull requests of the disclosure, attach too.
    const later = [
      { stages: ['forward-merge'], headBranch: 'hotfix/1-into-develop', repository: EMBARGO },
      { stages: ['disclose'], headBranch: 'security/1-develop', repository: CORE },
    ];
    for (const { stages, headBranch, repository } of later) {
      const decision = await rules.pullRequestOpened!(context({ board: 'hotfix', stages, headBranch, number: 70, repository, url: SECURITY_ISSUE, intake: true }));
      assert.deepEqual((decision as { attachTo?: unknown }).attachTo, { workItemId: 'card-1' }, headBranch);
      assert.deepEqual(filed(decision), filedPullRequest(70, repository), headBranch);
    }
  });

  test('give the pull request a card of its own when it is not a factory pull request of a security card', async () => {
    let reads = 0;
    let enabled = true;
    let fail = false;
    const rules = hotfixGithubRules({
      ...options(async () => {
        reads++;
        if (fail) throw new Error('Bad credentials');
        return embargoStatus();
      }),
      enabled: () => enabled,
    });
    const attachTo = async (overrides: Partial<Parameters<typeof context>[0]>) => {
      const decision = await rules.pullRequestOpened!(
        context({ board: 'hotfix', stages: ['execute'], headBranch: 'hotfix/1-20x', number: 67, repository: EMBARGO, url: SECURITY_ISSUE, intake: true, ...overrides }),
      );
      assert.equal((decision as { type?: string } | undefined)?.type, 'upsertLinkedWorkItem');
      return (decision as { attachTo?: unknown }).attachTo;
    };
    // A card of an issue in the repository of the release lines: Factory attaches its pull requests itself.
    assert.equal(await attachTo({ url: 'https://github.com/opencrvs/opencrvs-core/issues/1', repository: CORE }), undefined);
    // A pull request of a person, and a branch of another issue.
    assert.equal(await attachTo({ factoryAuthored: false }), undefined);
    assert.equal(await attachTo({ headBranch: 'hotfix/2-20x' }), undefined);
    // A card on another board, or while the hotfix rules are off.
    assert.equal(await attachTo({ board: 'work' }), undefined);
    enabled = false;
    assert.equal(await attachTo({}), undefined);
    enabled = true;
    assert.equal(reads, 0);
    // A branch of the issue in a repository that has no pull request of the hotfix.
    assert.equal(await attachTo({ repository: 'opencrvs/opencrvs-farajaland' }), undefined);
    assert.equal(reads, 1);
    // GitHub cannot be read: the pull request gets a card of its own, as before.
    fail = true;
    assert.equal(await attachTo({}), undefined);
    assert.equal(reads, 2);
  });

  test('move a security card back from Needs a person when a person merges its sync pull request, and not when a person closes it', async () => {
    const rules = hotfixGithubRules(options(async () => securityStatus([null, null], { started: false, states: [null, null, null] }, 'forward-missing')));
    const sync = { board: 'hotfix', stages: ['needs-person'], headBranch: 'sync/1-develop-81456526', baseBranch: 'develop', number: 75, repository: EMBARGO, url: SECURITY_ISSUE };
    assert.deepEqual(await rules.pullRequestMerged!(context(sync)), {
      type: 'transition',
      idempotencyKey: 'delivery-1:hotfix-sync-forward-merge',
      board: 'hotfix',
      stage: 'forward-merge',
      message: {
        text: 'The sync pull request opencrvs/opencrvs-embargo#75 merged, so develop in opencrvs/opencrvs-embargo has the head of the public develop. The factory goes on with the forward merge.',
      },
    });
    assert.equal(await rules.pullRequestClosed!(context({ ...sync, merged: false })), undefined);
    // The sync branch of another issue, the same branch in a public repository, and a card of an issue in the repository of the release lines.
    assert.equal(await rules.pullRequestMerged!(context({ ...sync, headBranch: 'sync/2-develop-81456526' })), undefined);
    assert.equal(await rules.pullRequestMerged!(context({ ...sync, repository: CORE })), undefined);
    assert.equal(await rules.pullRequestMerged!(context({ ...sync, url: 'https://github.com/opencrvs/opencrvs-core/issues/1', repository: CORE })), undefined);
  });

  test('attach a sync pull request to the security card, and never move the card to Review for it', async () => {
    const review = { type: 'transition', idempotencyKey: 'other:review', board: 'hotfix', stage: 'pr-review' } as const;
    const rules = hotfixGithubRules(options(async () => embargoStatus()), {
      pullRequestOpened: async opened => (opened.pullRequestIntake ? { ...filedPullRequest(75), type: 'upsertLinkedWorkItem', source: 'github-pr', idempotencyKey: 'other:intake' } : review),
    });
    const sync = { board: 'hotfix', stages: ['execute'], headBranch: 'sync/1-20x-81456526', number: 75, repository: EMBARGO, url: SECURITY_ISSUE };
    const intake = await rules.pullRequestOpened!(context({ ...sync, intake: true }));
    assert.deepEqual((intake as { attachTo?: unknown }).attachTo, { workItemId: 'card-1' });
    // The second evaluation would move the card from Building to Review. A sync pull request is not the fix.
    assert.equal(await rules.pullRequestOpened!(context(sync)), undefined);
    // A sync pull request in a public repository gets a card of its own.
    const outside = await rules.pullRequestOpened!(context({ ...sync, repository: CORE, intake: true }));
    assert.equal((outside as { attachTo?: unknown }).attachTo, undefined);
  });

  test('change only the decision that files an opened pull request, and keep the other rules of the deployment', async () => {
    const review = { type: 'transition', idempotencyKey: 'other:review', board: 'hotfix', stage: 'pr-review' } as const;
    const rules = hotfixGithubRules(options(async () => embargoStatus()), {
      pullRequestOpened: async opened => (opened.pullRequestIntake ? { ...filedPullRequest(67), type: 'upsertLinkedWorkItem', source: 'github-pr', idempotencyKey: 'other:intake' } : review),
    });
    const intake = await rules.pullRequestOpened!(context({ board: 'hotfix', stages: ['execute'], headBranch: 'hotfix/1-20x', number: 67, repository: EMBARGO, url: SECURITY_ISSUE, intake: true }));
    assert.equal((intake as { idempotencyKey?: string }).idempotencyKey, 'other:intake');
    assert.deepEqual((intake as { attachTo?: unknown }).attachTo, { workItemId: 'card-1' });
    // The second evaluation moves a hotfix card of the repository of the release lines to Review. The rule does not change it.
    const move = await rules.pullRequestOpened!(context({ board: 'hotfix', stages: ['execute'], headBranch: 'hotfix/1-20x', number: 67, repository: CORE }));
    assert.deepEqual(move, review);
  });

  test('move a security card to Waiting for review, not to Review: Factory cannot check out its pull request', async () => {
    const review = { type: 'transition', idempotencyKey: 'other:review', board: 'hotfix', stage: 'pr-review' } as const;
    const rules = hotfixGithubRules(options(async () => embargoStatus()), { pullRequestOpened: async () => review });
    const move = await rules.pullRequestOpened!(context({ board: 'hotfix', stages: ['execute'], headBranch: 'hotfix/1-20x', number: 67, repository: EMBARGO, url: SECURITY_ISSUE }));
    assert.deepEqual(move, { ...review, stage: 'embargo-review' });
    // A card on another board keeps the move.
    assert.deepEqual(await rules.pullRequestOpened!(context({ board: 'work', stages: ['execute'], headBranch: 'hotfix/1-20x', number: 67, repository: EMBARGO, url: SECURITY_ISSUE })), review);
  });

  test('move a security card from Waiting for review to Forward merge when its original pull request merges', () => {
    const waiting = securityStatus([null, null], { started: false, states: [null, null, null] }, 'forward-missing');
    assert.equal(hotfixMove(waiting, ev(10, 'hotfix/1-20x', EMBARGO), 'embargo-review', PHASES)?.stage, 'forward-merge');
  });
});
