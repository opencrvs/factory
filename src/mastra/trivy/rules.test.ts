import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { trivyGithubRules } from './rules.ts';

const rules = trivyGithubRules({ boardKey: 'automations', codeRepository: 'opencrvs/opencrvs-core' });
type Context = Parameters<NonNullable<typeof rules.pullRequestOpened>>[0];

/** An opened pull request, in the evaluation of Factory that files it. */
async function attachedTo(overrides: { board?: string; issue?: string; repository?: string; factoryAuthored?: boolean } = {}): Promise<unknown> {
  const decision = await rules.pullRequestOpened!({
    actor: { type: 'github', login: 'opencrvs-factory[bot]', trusted: false, factoryAuthored: true },
    ingress: { id: 'delivery-1' },
    event: 'pullRequestOpened',
    factory: { createdAt: '2026-01-01T00:00:00Z' },
    repository: { id: 1, fullName: overrides.repository ?? 'opencrvs/opencrvs-core' },
    board: overrides.board ?? 'automations',
    item: { id: 'card-1', title: 'Vulnerable dependency: tar', url: overrides.issue ?? 'https://github.com/opencrvs/security/issues/151', stages: ['execute'] },
    pullRequestIntake: true,
    intake: { board: 'work', initialPhase: 'intake' },
    pullRequest: {
      number: 14900,
      title: 'chore(deps): update tar',
      url: 'https://github.com/opencrvs/opencrvs-core/pull/14900',
      state: 'open',
      draft: false,
      merged: false,
      factoryAuthored: overrides.factoryAuthored ?? true,
      headBranch: 'deps/tar',
      baseBranch: 'develop',
      createdAt: '2026-12-23T07:00:00Z',
    },
  } as unknown as Context);
  assert.equal(decision?.type, 'upsertLinkedWorkItem');
  return (decision as { attachTo?: unknown }).attachTo;
}

describe('trivyGithubRules', () => {
  test('attaches the pull request in opencrvs-core to the card of the security issue', async () => {
    assert.deepEqual(await attachedTo(), { workItemId: 'card-1' });
  });

  test('leaves every other pull request to the other rules', async () => {
    assert.equal(await attachedTo({ board: 'hotfix' }), undefined);
    assert.equal(await attachedTo({ issue: 'https://github.com/opencrvs/opencrvs-core/issues/151' }), undefined);
    assert.equal(await attachedTo({ repository: 'opencrvs/infrastructure' }), undefined);
    assert.equal(await attachedTo({ factoryAuthored: false }), undefined);
  });

  test('keeps the rules of the base', async () => {
    const merged = () => undefined;
    assert.equal(trivyGithubRules({ boardKey: 'automations', codeRepository: 'a/b' }, { pullRequestMerged: merged }).pullRequestMerged, merged);
  });
});
