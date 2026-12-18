import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkSecurityIssue,
  DISCLOSED_MARKER,
  disclosureBranch,
  embargoLineSync,
  patchComment,
  readSecurityStatus,
  savedPatches,
  securityStage,
  mergeCommand,
  syncBranch,
  syncCommand,
  syncIssue,
  type SavedPatch,
} from './security.ts';
import type { DisclosureStatus } from './status.ts';
import { CONFIG, FakeCore, fakeSecurity, pull, SECURITY } from './test-support.ts';

describe('disclosureBranch', () => {
  test('names the public branch after the issue and the base without dots', () => {
    assert.equal(disclosureBranch(137, 'release/2.0.x'), 'security/137-20x');
    assert.equal(disclosureBranch(137, 'develop'), 'security/137-develop');
    assert.equal(disclosureBranch(137, 'feature/a.b'), 'security/137-feature-ab');
  });
});

describe('syncBranch', () => {
  test('names the sync branch after the issue, the base without dots and the public head, and reads the issue back', () => {
    assert.equal(syncBranch(24, 'develop', '81456526a1b2c3'), 'sync/24-develop-81456526');
    assert.equal(syncBranch(24, 'release/2.1.x', '81456526a1b2c3'), 'sync/24-21x-81456526');
    assert.equal(syncIssue('sync/24-develop-81456526'), 24);
    assert.equal(syncIssue('hotfix/24-into-develop'), null);
    assert.equal(syncIssue('security/24-develop'), null);
  });
});

describe('the patches on the security issue', () => {
  const patch = 'From 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Fix\n\n````md\n```js\ncode\n```\n````\n';

  test('read back the same patch, also when it has fences of its own', () => {
    const comment = patchComment('opencrvs/opencrvs-countryconfig', 'release/2.0.x', patch);
    assert.match(comment, /^`{5}diff$/m);
    assert.deepEqual(savedPatches([comment]), [{ repository: 'opencrvs/opencrvs-countryconfig', base: 'release/2.0.x', patch }]);
  });

  test('keep the latest patch for each repository and base, and ignore other comments', () => {
    const newer = patch.replace('Fix', 'Fix again');
    const patches = savedPatches([
      patchComment('opencrvs/opencrvs-countryconfig', 'release/2.0.x', patch),
      'An unrelated comment',
      patchComment('opencrvs/opencrvs-farajaland', 'develop', patch),
      patchComment('opencrvs/opencrvs-countryconfig', 'release/2.0.x', newer),
      '<!-- opencrvs-factory:hotfix-patch repository=a/b base=main -->\nno fence',
    ]);
    assert.deepEqual(
      patches.map((saved: SavedPatch) => [saved.repository, saved.base, saved.patch.includes('Fix again')]),
      [
        ['opencrvs/opencrvs-countryconfig', 'release/2.0.x', true],
        ['opencrvs/opencrvs-farajaland', 'develop', false],
      ],
    );
  });
});

describe('securityStage', () => {
  const disclosure = (started: boolean, states: Array<'open' | 'merged' | 'closed' | null>): DisclosureStatus => ({
    started,
    targets: states.map((state, index) => ({
      repository: 'opencrvs/opencrvs-core',
      target: `t${index}`,
      base: `b${index}`,
      head: `security/1-b${index}`,
      patch: false,
      pullRequest: state ? pull({ number: index + 1, base: `b${index}`, head: `security/1-b${index}`, state }) : null,
    })),
  });

  test('waits for the disclosure when every embargo pull request is merged, and keeps the embargo stage before', () => {
    assert.equal(securityStage('forward-open', disclosure(false, [null])), 'forward-open');
    assert.equal(securityStage('all-merged', disclosure(false, [null])), 'disclosure-wait');
    assert.equal(securityStage('confirm-skip', disclosure(false, [null])), 'confirm-skip');
  });

  test('after the disclosure starts, reads the public pull requests', () => {
    assert.equal(securityStage('all-merged', disclosure(true, [null, 'open'])), 'disclosure-open');
    assert.equal(securityStage('confirm-skip', disclosure(true, ['merged', 'merged'])), 'all-merged');
    assert.equal(securityStage('all-merged', disclosure(true, ['merged', 'closed'])), 'closed-unmerged');
    assert.equal(securityStage('all-merged', disclosure(true, ['merged', 'merged'])), 'all-merged');
  });
});

describe('readSecurityStatus', () => {
  function setup() {
    const core = new FakeCore();
    const security = fakeSecurity();
    security.issues.issues.set(137, { number: 137, labels: ['hotfix:2.1.x'], body: null });
    security.embargo.commits.set('m21', { sha: 'm21', message: 'Fix', parents: ['p'] });
    security.embargo.pulls.push(
      pull({ number: 5, base: 'release/2.1.x', head: 'hotfix/137-21x', state: 'merged', mergeCommitSha: 'm21' }),
      pull({ number: 6, base: 'develop', head: 'hotfix/137-into-develop', state: 'merged', mergeCommitSha: 'm21' }),
    );
    return { core, ...security };
  }

  test('reads the embargo pull requests, then the public pull requests of the disclosure', async () => {
    const { core, sites, issues } = setup();
    const waiting = await readSecurityStatus(CONFIG, core, sites, 137);
    assert.ok('stage' in waiting);
    assert.equal(waiting.stage, 'disclosure-wait');
    assert.equal(waiting.embargo, true);
    assert.equal(waiting.codeRepository, 'opencrvs/opencrvs-embargo');
    assert.equal(waiting.original.pullRequest?.number, 5);
    assert.deepEqual(
      waiting.disclosure?.targets.map(target => target.head),
      ['security/137-21x', 'security/137-develop'],
    );

    issues.comments.set(137, [`${DISCLOSED_MARKER}\nstarted`]);
    core.pulls.push(pull({ number: 40, base: 'release/2.1.x', head: 'security/137-21x', state: 'merged' }), pull({ number: 41, base: 'develop', head: 'security/137-develop', state: 'open' }));
    const open = await readSecurityStatus(CONFIG, core, sites, 137);
    assert.ok('stage' in open);
    assert.equal(open.stage, 'disclosure-open');
    core.pulls[1] = { ...core.pulls[1]!, state: 'merged' };
    const done = await readSecurityStatus(CONFIG, core, sites, 137);
    assert.ok('stage' in done);
    assert.equal(done.stage, 'all-merged');
  });

  test('adds a target for each kept patch of a patch repository, and none for another repository', async () => {
    const { core, sites, issues } = setup();
    const patch = 'From 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001\n';
    issues.comments.set(137, [patchComment('opencrvs/opencrvs-countryconfig', 'release/2.1.x', patch), patchComment('opencrvs/unknown', 'main', patch)]);
    const status = await readSecurityStatus(CONFIG, core, sites, 137);
    assert.ok('stage' in status);
    assert.deepEqual(
      status.disclosure?.targets.map(target => `${target.repository} ${target.head} ${target.patch}`),
      ['opencrvs/opencrvs-core security/137-21x false', 'opencrvs/opencrvs-core security/137-develop false', 'opencrvs/opencrvs-countryconfig security/137-21x true'],
    );
  });

  test('rejects an issue of the security repository like any hotfix issue', async () => {
    const { core, sites } = setup();
    assert.deepEqual(await readSecurityStatus(CONFIG, core, sites, 999), {
      ok: false,
      issue: 999,
      code: 'no-version',
      reason: 'There is no issue #999 in opencrvs/security.',
    });
    const rejected = checkSecurityIssue(CONFIG, SECURITY, { number: 1, labels: ['hotfix:1.9.x'] });
    assert.equal(rejected.ok, false);
  });
});

describe('embargoLineSync', () => {
  test('is up to date when the embargo branch has the head of the line in the repository of the release lines', async () => {
    const core = new FakeCore();
    const { sites } = fakeSecurity();
    assert.deepEqual(await embargoLineSync(CONFIG, core, sites, 'release/2.0.x', 24), { status: 'up-to-date', base: 'release/2.0.x', embargoHead: 'sha-20x' });
  });

  test('gives the command that replaces the embargo branch with the public one, with a lease on the head that it read', async () => {
    const core = new FakeCore();
    const { sites, embargo } = fakeSecurity();
    embargo.branches.set('develop', 'old-develop');
    const sync = await embargoLineSync(CONFIG, core, sites, 'develop', 24);
    assert.ok(sync.status === 'sync-needed');
    assert.equal(sync.command, syncCommand(CONFIG.repository, 'develop', 'old-develop'));
    assert.equal(
      sync.command,
      [
        'git fetch https://github.com/opencrvs/opencrvs-core.git +refs/heads/develop:refs/remotes/core/develop',
        'git push --force-with-lease=refs/heads/develop:old-develop origin refs/remotes/core/develop:refs/heads/develop',
      ].join(' && '),
    );
  });

  test('merges the public branch into an embargo branch that has a fix of the factory that is not public yet, and ignores the pull requests of people', async () => {
    const core = new FakeCore();
    const { sites, embargo } = fakeSecurity();
    embargo.branches.set('release/2.1.x', 'old-21x');
    embargo.pulls.push(
      pull({ number: 3, base: 'release/2.1.x', head: 'hotfix/120-into-21x', state: 'merged' }),
      pull({ number: 4, base: 'release/2.1.x', head: 'hotfix/121-21x', state: 'merged' }),
      pull({ number: 5, base: 'release/2.1.x', head: 'hotfix/122-21x', state: 'open' }),
      pull({ number: 6, base: 'release/2.0.x', head: 'hotfix/123-20x', state: 'merged' }),
    );
    embargo.personPulls.add(4);
    const sync = await embargoLineSync(CONFIG, core, sites, 'release/2.1.x', 24);
    assert.ok(sync.status === 'merge-needed');
    assert.deepEqual(sync.undisclosed, [{ number: 3, issue: 120, head: 'hotfix/120-into-21x' }]);
    assert.equal(sync.embargoHead, 'old-21x');
    assert.equal(sync.command, mergeCommand(CONFIG.repository, 'release/2.1.x', 'old-21x'));
    assert.match(sync.message, /#3 \(opencrvs\/security#120\)/);
    // Conflicts go to a sync pull request, never straight to the embargo line.
    assert.equal(sync.syncBranch, 'sync/24-21x-sha-21x');
    assert.match(sync.message, /never push the merge to release\/2.1.x/);
    assert.match(sync.message, /git push origin HEAD:refs\/heads\/sync\/24-21x-sha-21x/);
    // When the public pull request of that fix is merged, the factory replaces the line again.
    core.pulls.push(pull({ number: 50, base: 'release/2.1.x', head: 'security/120-21x', state: 'merged' }));
    assert.equal((await embargoLineSync(CONFIG, core, sites, 'release/2.1.x', 24)).status, 'sync-needed');
  });

  test('waits for an open sync pull request into the line, of this card or of another card', async () => {
    const core = new FakeCore();
    const { sites, embargo } = fakeSecurity();
    embargo.branches.set('develop', 'old-develop');
    embargo.pulls.push(pull({ number: 65, base: 'develop', head: 'hotfix/137-into-develop', state: 'merged' }));
    embargo.pulls.push(pull({ number: 70, base: 'develop', head: 'sync/24-develop-sha-deve', state: 'open' }));
    const own = await embargoLineSync(CONFIG, core, sites, 'develop', 24);
    assert.ok(own.status === 'sync-pull-request');
    assert.equal(own.pullRequest.number, 70);
    assert.match(own.message, /open no second sync pull request/);
    assert.match(own.message, /the card goes back on its own/);
    const other = await embargoLineSync(CONFIG, core, sites, 'develop', 142);
    assert.ok(other.status === 'sync-pull-request');
    assert.match(other.message, /the sync pull request of opencrvs\/security#24\. When a person merges it, a person moves this card back/);
    // Another open pull request into the line is not a sync pull request.
    embargo.pulls[1] = pull({ number: 70, base: 'develop', head: 'hotfix/142-into-develop', state: 'open' });
    assert.equal((await embargoLineSync(CONFIG, core, sites, 'develop', 24)).status, 'merge-needed');
  });

  test('sends a closed sync pull request, and a sync pull request merged without a merge commit, to a person', async () => {
    const core = new FakeCore();
    const { sites, embargo } = fakeSecurity();
    embargo.branches.set('develop', 'old-develop');
    embargo.pulls.push(pull({ number: 65, base: 'develop', head: 'hotfix/137-into-develop', state: 'merged' }));
    embargo.pulls.push(pull({ number: 70, base: 'develop', head: syncBranch(24, 'develop', 'sha-develop'), state: 'closed' }));
    const closed = await embargoLineSync(CONFIG, core, sites, 'develop', 24);
    assert.ok(closed.status === 'sync-pull-request');
    assert.match(closed.message, /closed the sync pull request #70 .* Do not open it again/);
    // A merge with a squash or a rebase does not give the line the head of the public line.
    embargo.pulls[1] = pull({ number: 70, base: 'develop', head: syncBranch(24, 'develop', 'sha-develop'), state: 'merged' });
    const squashed = await embargoLineSync(CONFIG, core, sites, 'develop', 24);
    assert.equal(squashed.status, 'failed');
    assert.match(squashed.message, /not with a merge commit/);
    // A merged sync pull request is not a fix that is not public yet.
    core.pulls.push(pull({ number: 50, base: 'develop', head: 'security/137-develop', state: 'merged' }));
    assert.equal((await embargoLineSync(CONFIG, core, sites, 'develop', 24)).status, 'sync-needed');
  });

  test('the merge command merges the public branch into the head that the check read, and pushes without force', () => {
    const command = mergeCommand(CONFIG.repository, 'release/2.0.x', 'emb-20x');
    assert.equal(
      command,
      [
        'git fetch https://github.com/opencrvs/opencrvs-core.git +refs/heads/release/2.0.x:refs/remotes/core/release/2.0.x',
        'git fetch origin +refs/heads/release/2.0.x:refs/remotes/origin/release/2.0.x',
        'git checkout --detach emb-20x',
        'git merge --no-ff --no-edit -m "Merge release/2.0.x of opencrvs/opencrvs-core" refs/remotes/core/release/2.0.x',
        'git push origin HEAD:refs/heads/release/2.0.x',
      ].join(' && '),
    );
    assert.doesNotMatch(command, /--force|\+HEAD|\s-f\b/);
  });

  test('fails when a branch cannot be read', async () => {
    const core = new FakeCore();
    const { sites, embargo } = fakeSecurity();
    embargo.branches.delete('release/2.1.x');
    const sync = await embargoLineSync(CONFIG, core, sites, 'release/2.1.x', 24);
    assert.equal(sync.status, 'failed');
  });
});
