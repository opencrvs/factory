import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { RELEASE_PHASES } from '../boards/release.ts';
import { releaseGithubRules, releasePullRequestOf, type ReleaseRulesOptions } from './rules.ts';

const OPTIONS: ReleaseRulesOptions = {
  boardKey: 'release',
  phases: { waitingForReview: RELEASE_PHASES.waitingForReview, waitingForGo: RELEASE_PHASES.waitingForGo, needsPerson: RELEASE_PHASES.needsPerson },
};

type Rule = NonNullable<ReturnType<typeof releaseGithubRules>['pullRequestMerged']>;
type Context = Parameters<Rule>[0];

function context(overrides: {
  board?: string;
  stages?: string[];
  title?: string;
  headBranch?: string;
  baseBranch?: string;
  merged?: boolean;
  /** An opened pull request, in the first evaluation of Factory, which files the pull request. */
  intake?: boolean;
  factoryAuthored?: boolean;
}): Context {
  return {
    tenant: { orgId: 'org', projectId: 'project' },
    actor: { type: 'github', login: 'opencrvs-factory[bot]', trusted: false, factoryAuthored: true },
    ingress: { id: 'delivery-1' },
    cause: 'github',
    causalChain: [],
    configVersion: 'test',
    event: overrides.intake ? 'pullRequestOpened' : 'pullRequestMerged',
    deliveryId: 'delivery-1',
    factory: { createdAt: '2026-01-01T00:00:00Z' },
    repository: { id: 1, fullName: 'opencrvs/opencrvs-core' },
    board: overrides.board ?? 'release',
    item: {
      id: 'card-1',
      title: overrides.title ?? 'Release 2.1.5',
      url: 'https://github.com/opencrvs/opencrvs-core/issues/14804',
      stages: overrides.stages ?? [RELEASE_PHASES.waitingForReview],
    } as unknown as Context['item'],
    ...(overrides.intake ? { pullRequestIntake: true, intake: { board: 'work', initialPhase: 'intake' } } : {}),
    pullRequest: {
      number: 14900,
      title: 'chore: release 2.1.5',
      url: 'https://github.com/opencrvs/opencrvs-core/pull/14900',
      state: overrides.intake ? 'open' : 'closed',
      draft: false,
      merged: overrides.intake ? false : (overrides.merged ?? true),
      factoryAuthored: overrides.factoryAuthored ?? true,
      headBranch: overrides.headBranch ?? 'release-pr/2.1.5',
      baseBranch: overrides.baseBranch ?? 'release/2.1.x',
      createdAt: '2026-12-21T07:00:00Z',
    },
  } as unknown as Context;
}

describe('releasePullRequestOf', () => {
  test('is the version of the card for its own release pull request only', () => {
    assert.equal(releasePullRequestOf(context({}), 'release'), '2.1.5');
    assert.equal(releasePullRequestOf(context({ headBranch: 'release-pr/2.1.6' }), 'release'), null);
    assert.equal(releasePullRequestOf(context({ baseBranch: 'develop' }), 'release'), null);
    assert.equal(releasePullRequestOf(context({ title: 'Release 2.1.x' }), 'release'), null);
    assert.equal(releasePullRequestOf(context({ board: 'work' }), 'release'), null);
  });
});

describe('releaseGithubRules', () => {
  const rules = releaseGithubRules(OPTIONS);

  test('attaches the release pull request to the release card, not to a card of its own', async () => {
    const decision = (await rules.pullRequestOpened!(context({ intake: true, stages: [RELEASE_PHASES.releasePullRequest] }))) as Record<string, unknown> | undefined;
    assert.equal(decision?.type, 'upsertLinkedWorkItem');
    assert.deepEqual(decision?.attachTo, { workItemId: 'card-1' });
    // A pull request of a person, or from another branch, keeps the default rule.
    const person = (await rules.pullRequestOpened!(context({ intake: true, factoryAuthored: false }))) as Record<string, unknown> | undefined;
    assert.equal(person?.attachTo, undefined);
    const other = (await rules.pullRequestOpened!(context({ intake: true, headBranch: 'fix/thing' }))) as Record<string, unknown> | undefined;
    assert.equal(other?.attachTo, undefined);
  });

  test('moves the card from Waiting for review to Waiting for go when people merge the release pull request', async () => {
    const decision = (await rules.pullRequestMerged!(context({}))) as Record<string, unknown> | undefined;
    assert.equal(decision?.type, 'transition');
    assert.equal(decision?.stage, RELEASE_PHASES.waitingForGo);
    assert.match(String((decision?.message as { text: string }).text), /#14900 merged/);
    // In another phase the card stays: a person moved it.
    assert.equal(await rules.pullRequestMerged!(context({ stages: [RELEASE_PHASES.release] })), undefined);
  });

  test('moves the card to Needs a person when people close the release pull request without a merge', async () => {
    const decision = (await rules.pullRequestClosed!(context({ merged: false }))) as Record<string, unknown> | undefined;
    assert.equal(decision?.stage, RELEASE_PHASES.needsPerson);
  });

  test('leaves the other pull requests and boards to the rules that they had', async () => {
    const withBase = releaseGithubRules(OPTIONS, {
      pullRequestMerged: async () => ({ type: 'transition', idempotencyKey: 'base', board: 'hotfix', stage: 'done' }),
    });
    assert.deepEqual(await withBase.pullRequestMerged!(context({ board: 'hotfix', headBranch: 'hotfix/1-20x', baseBranch: 'release/2.0.x' })), {
      type: 'transition',
      idempotencyKey: 'base',
      board: 'hotfix',
      stage: 'done',
    });
    // Factory's default rule moves no release card: the release board has no pull request loop.
    assert.equal(await rules.pullRequestMerged!(context({ headBranch: 'fix/thing' })), undefined);
  });
});
