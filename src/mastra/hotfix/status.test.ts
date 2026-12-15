import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { currentPullRequest, findCherryPick, readHotfixStatus, skipComment, skippedTargets, stageOf, type TargetStatus } from './status.ts';
import { CONFIG, FakeCore, pull } from './test-support.ts';

function core(): FakeCore {
  const github = new FakeCore();
  github.issues.set(14194, { number: 14194, labels: ['hotfix:2.0.x'], body: null });
  return github;
}

const target = (overrides: Partial<TargetStatus>): TargetStatus => ({ target: '2.1.x', base: 'release/2.1.x', head: 'hotfix/1-into-21x', pullRequest: null, skipped: null, ...overrides });

describe('findCherryPick', () => {
  test('cherry-picks the one commit of a squash merge', async () => {
    const github = core();
    github.commits.set('squash', { sha: 'squash', message: 'Fix the thing (#20)', parents: ['base'] });
    github.pullCommits.set(20, [
      { sha: 'a', message: 'one' },
      { sha: 'b', message: 'two' },
    ]);
    const merged = pull({ number: 20, base: 'release/2.0.x', head: 'hotfix/14194-20x', state: 'merged', mergeCommitSha: 'squash' });
    assert.deepEqual(await findCherryPick(github, merged), { method: 'squash', commits: ['squash'], mainline: false });
  });

  test('cherry-picks a merge commit with -m 1', async () => {
    const github = core();
    github.commits.set('merge', { sha: 'merge', message: 'Merge pull request #20', parents: ['base', 'b'] });
    const merged = pull({ number: 20, base: 'release/2.0.x', head: 'hotfix/14194-20x', state: 'merged', mergeCommitSha: 'merge' });
    assert.deepEqual(await findCherryPick(github, merged), { method: 'merge', commits: ['merge'], mainline: true });
  });

  test('cherry-picks the commits of a rebase merge in their order', async () => {
    const github = core();
    github.pullCommits.set(20, [
      { sha: 'a', message: 'one' },
      { sha: 'b', message: 'two\n' },
    ]);
    github.commits.set('b2', { sha: 'b2', message: 'two', parents: ['a2'] });
    github.commits.set('a2', { sha: 'a2', message: 'one', parents: ['base'] });
    const merged = pull({ number: 20, base: 'release/2.0.x', head: 'hotfix/14194-20x', state: 'merged', mergeCommitSha: 'b2' });
    assert.deepEqual(await findCherryPick(github, merged), { method: 'rebase', commits: ['a2', 'b2'], mainline: false });
  });

  test('has nothing to cherry-pick before the merge', async () => {
    assert.equal(await findCherryPick(core(), pull({ number: 20, base: 'release/2.0.x', head: 'x' })), null);
  });
});

describe('currentPullRequest', () => {
  test('takes an open one first, then a merged one, then the newest closed one, into the base', () => {
    const pulls = [
      pull({ number: 1, base: 'release/2.1.x', head: 'h', state: 'closed' }),
      pull({ number: 3, base: 'release/2.1.x', head: 'h', state: 'closed' }),
      pull({ number: 2, base: 'develop', head: 'h', state: 'open' }),
    ];
    assert.equal(currentPullRequest(pulls, 'release/2.1.x')?.number, 3);
    assert.equal(currentPullRequest([...pulls, pull({ number: 4, base: 'release/2.1.x', head: 'h', state: 'merged' })], 'release/2.1.x')?.number, 4);
    assert.equal(currentPullRequest(pulls, 'develop')?.number, 2);
    assert.equal(currentPullRequest(pulls, 'release/2.0.x'), null);
  });
});

describe('the skips', () => {
  test('come only from the marker comments, with their reason', () => {
    const comments = ['A comment', skipComment('develop', 'develop already has the fix from #99.')];
    assert.deepEqual([...skippedTargets(comments)], [['develop', 'develop already has the fix from #99.']]);
  });
});

describe('stageOf', () => {
  const original = (state: 'open' | 'merged' | 'closed') => target({ target: '2.0.x', base: 'release/2.0.x', pullRequest: pull({ number: 1, base: 'release/2.0.x', head: 'x', state }) });
  const forward = (state: 'open' | 'merged' | 'closed' | null, skipped: string | null = null) =>
    target({ pullRequest: state ? pull({ number: 2, base: 'release/2.1.x', head: 'y', state }) : null, skipped });

  test('follows the hotfix from the build to the last merge', () => {
    assert.equal(stageOf(target({}), [forward(null)]), 'building');
    assert.equal(stageOf(original('open'), [forward(null)]), 'original-open');
    assert.equal(stageOf(original('merged'), [forward(null)]), 'forward-missing');
    assert.equal(stageOf(original('merged'), [forward('merged'), forward('open')]), 'forward-open');
    assert.equal(stageOf(original('merged'), [forward('merged'), forward('merged')]), 'all-merged');
  });

  test('needs a person for a pull request closed without a merge, and for a skip', () => {
    assert.equal(stageOf(original('merged'), [forward('closed'), forward('merged')]), 'closed-unmerged');
    assert.equal(stageOf(original('closed'), [forward(null)]), 'closed-unmerged');
    assert.equal(stageOf(original('merged'), [forward('merged'), forward(null, 'Not needed.')]), 'confirm-skip');
    assert.equal(stageOf(original('merged'), [forward('open'), forward(null, 'Not needed.')]), 'forward-open');
  });
});

describe('readHotfixStatus', () => {
  test('reads the pull requests by their branch names', async () => {
    const github = core();
    github.commits.set('m', { sha: 'm', message: 'Fix', parents: ['p'] });
    github.pulls.push(
      pull({ number: 20, base: 'release/2.0.x', head: 'hotfix/14194-20x', state: 'merged', mergeCommitSha: 'm' }),
      pull({ number: 21, base: 'release/2.1.x', head: 'hotfix/14194-into-21x', state: 'open' }),
      // A pull request from the right branch into another base does not count.
      pull({ number: 22, base: 'develop', head: 'hotfix/14194-into-21x', state: 'open' }),
    );
    const status = await readHotfixStatus(CONFIG, github, 14194);
    assert.ok('stage' in status);
    assert.equal(status.stage, 'forward-missing');
    assert.equal(status.original.pullRequest?.number, 20);
    assert.deepEqual(status.original.cherryPick, { method: 'squash', commits: ['m'], mainline: false });
    assert.deepEqual(
      status.forward.map(entry => [entry.target, entry.pullRequest?.number ?? null]),
      [
        ['2.1.x', 21],
        ['develop', null],
      ],
    );
  });

  test('gives the rejection for an issue that is not a correct hotfix issue', async () => {
    const github = core();
    github.issues.set(5, { number: 5, labels: [], body: null });
    const status = await readHotfixStatus(CONFIG, github, 5);
    assert.ok(!('stage' in status) && status.code === 'no-version');
    const missing = await readHotfixStatus(CONFIG, github, 6);
    assert.ok(!('stage' in missing));
  });
});
