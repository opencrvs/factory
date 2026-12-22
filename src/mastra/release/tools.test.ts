import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { FakeDocs } from '../hotfix/test-support.ts';
import type { BoundCard } from '../hotfix/tools.ts';
import { publishTool, pullRequestTool, releaseCardOf, scopeTool, toolkitPublishTool, type ReleaseToolsOptions } from './tools.ts';
import { CONFIG, FakeInfrastructure, FakeNpm, FakeReleaseCore, RELEASE_ISSUE } from './test-support.ts';

const CARD: BoundCard = {
  board: 'release',
  stage: 'release',
  title: 'Release 2.1.5',
  issueUrl: `https://github.com/opencrvs/opencrvs-core/issues/${RELEASE_ISSUE}`,
};

function options(github = new FakeReleaseCore(), infrastructure = new FakeInfrastructure()): ReleaseToolsOptions {
  return { config: CONFIG, github, docs: new FakeDocs(), npm: new FakeNpm(), infrastructure, boardKey: 'release', phases: { release: 'release', releasePullRequest: 'release-pr' }, cardOf: async () => CARD };
}

describe('the release tools', () => {
  test('work only for the session of a release card in Release, with the version of its title', () => {
    const scope = { boardKey: 'release', config: CONFIG };
    const need = { stages: ['release'], version: '2.1.5' };
    assert.deepEqual(releaseCardOf(CARD, scope, need), { version: '2.1.5', issue: RELEASE_ISSUE });
    assert.match(releaseCardOf(null, scope, need) as string, /Only the session of a card on the release board/);
    assert.match(releaseCardOf({ ...CARD, board: 'hotfix' }, scope, need) as string, /Only the session of a card on the release board/);
    assert.match(releaseCardOf({ ...CARD, stage: 'prepare' }, scope, need) as string, /works only in: release/);
    assert.match(releaseCardOf({ ...CARD, title: 'Release 2.1.6' }, scope, need) as string, /names the version 2\.1\.6, not 2\.1\.5/);
    assert.match(releaseCardOf({ ...CARD, title: 'Release 2.1.x' }, scope, need) as string, /names no version/);
    assert.match(releaseCardOf({ ...CARD, issueUrl: 'https://github.com/opencrvs/security/issues/5' }, scope, need) as string, /not an issue of opencrvs\/opencrvs-core/);
  });

  test('refuse to publish from another phase, and change nothing', async () => {
    const github = new FakeReleaseCore();
    const result = await publishTool(options(github), { ...CARD, stage: 'verify' }, { version: '2.1.5' });
    assert.equal(result.status, 'refused');
    const toolkit = await toolkitPublishTool(options(github), { ...CARD, stage: 'prepare' }, '2.1.5');
    assert.equal(toolkit.status, 'refused');
    // The release pull request only from Release pull request.
    const pull = await pullRequestTool(options(github), CARD, { version: '2.1.5' });
    assert.equal(pull.status, 'refused');
    assert.deepEqual(github.calls, []);
  });

  test('prepare the release pull request from Release pull request', async () => {
    const github = new FakeReleaseCore();
    github.pulls.clear();
    const result = await pullRequestTool(options(github), { ...CARD, stage: 'release-pr' }, { version: '2.1.5' });
    assert.equal(result.status, 'branch-ready');
  });

  test('leave the release issue of the card out of the scope', async () => {
    const scope = await scopeTool(options(), CARD, '2.1.5');
    assert.ok(!scope.tickets.some(ticket => ticket.number === RELEASE_ISSUE));
    // The scope tool also reads the release of infrastructure.
    assert.equal(scope.infrastructure?.repository, 'opencrvs/infrastructure');
    // Without a release card, the release issue is a ticket, and it is not done.
    const other = await scopeTool(options(), null, '2.1.5');
    assert.ok(other.tickets.some(ticket => ticket.number === RELEASE_ISSUE && !ticket.done));
  });

  test('release the version of the card from Release', async () => {
    const result = await publishTool(options(), CARD, { version: '2.1.5' });
    assert.equal(result.status, 'released');
  });
});

describe('the release code and skills', () => {
  const SRC = join(import.meta.dirname, '..');
  const SKILLS = join(SRC, 'factory-skills');

  test('never merge a pull request and never approve a deployment', () => {
    const code = readdirSync(join(SRC, 'release'))
      .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'test-support.ts')
      .map(name => [name, readFileSync(join(SRC, 'release', name), 'utf8')] as const);
    for (const [name, text] of code) {
      assert.doesNotMatch(text, /pulls\.merge|\/merge['"`]|mergePullRequest|enablePullRequestAutoMerge|merge_method/, name);
      assert.doesNotMatch(text, /reviewPendingDeployments|pending_deployments/, name);
    }
    for (const skill of ['opencrvs-release-prepare', 'opencrvs-release-pull-request', 'opencrvs-release', 'opencrvs-release-verify']) {
      const text = readFileSync(join(SKILLS, skill, 'SKILL.md'), 'utf8');
      assert.doesNotMatch(text, /gh pr merge|--auto\b|git push/, skill);
      assert.match(text, /Never merge a pull request/, skill);
    }
    assert.match(readFileSync(join(SKILLS, 'opencrvs-release', 'SKILL.md'), 'utf8'), /Never approve the npm-publish environment/);
  });
});
