import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { HOTFIX_BOARD_KEY } from '../boards/hotfix.ts';
import { REJECTED_MARKER } from './issue.ts';
import { DISCLOSED_MARKER, savedPatches } from './security.ts';
import { readHotfixStatus, skipMarker } from './status.ts';
import { CONFIG, fakeSecurity, FakeCore, FakeDocs, pull, SECURITY_CONFIG } from './test-support.ts';
import {
  checkIssueTool,
  createHotfixTools,
  discloseTool,
  lineOfReleaseCard,
  neutralCommitCommand,
  nextSteps,
  prepareBranchTool,
  releaseNotesTool,
  releaseTool,
  savePatchTool,
  skipTargetTool,
  type BoundCard,
  type HotfixToolsOptions,
} from './tools.ts';

const ISSUE_URL = 'https://github.com/opencrvs/opencrvs-core/issues/14194';

function setup(card: BoundCard | null = null): { options: HotfixToolsOptions; github: FakeCore; docs: FakeDocs } {
  const github = new FakeCore();
  const docs = new FakeDocs();
  github.issues.set(14194, { number: 14194, labels: ['hotfix:2.0.x'], body: null });
  github.issues.set(1, { number: 1, labels: ['hotfix:1.9.x'], body: null });
  const options: HotfixToolsOptions = {
    config: CONFIG,
    github,
    docs,
    boardKey: HOTFIX_BOARD_KEY,
    phases: { check: 'check', build: 'execute', forwardMerge: 'forward-merge', release: 'release', disclose: 'disclose' },
    cardOf: async () => card,
  };
  return { options, github, docs };
}

const issueCard = (stage: string, issueUrl = ISSUE_URL): BoundCard => ({ board: 'hotfix', stage, title: 'Fix the thing', issueUrl });

const SECURITY_URL = 'https://github.com/opencrvs/security/issues/137';
const securityCard = (stage: string): BoundCard => issueCard(stage, SECURITY_URL);
const PATCH = 'From 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Serve only known files\n\n```ts\nconst x = 1;\n```\n';

/** The tools with the security mode on, and the security issue #137 for 2.0.x. */
function securitySetup(card: BoundCard | null = null) {
  const { options, github, docs } = setup(card);
  const security = fakeSecurity();
  security.issues.issues.set(137, { number: 137, labels: ['hotfix:2.0.x'], body: 'The details of the vulnerability.' });
  const securityOptions: HotfixToolsOptions = { ...options, config: SECURITY_CONFIG, security: security.sites };
  return { options: securityOptions, github, docs, ...security };
}
const releaseCard = (stage = 'release', title = 'Release 2.0.x'): BoundCard => ({ board: 'hotfix', stage, title, issueUrl: null });

describe('hotfix_check_issue', () => {
  test('rejects an unsupported version with one comment that gives the reason', async () => {
    const card = issueCard('check', 'https://github.com/opencrvs/opencrvs-core/issues/1');
    const { options, github } = setup(card);
    const first = await checkIssueTool(options, card, 1);
    assert.ok(!first.ok);
    assert.ok(first.commentUrl);
    const [comment] = github.comments.get(1)!;
    assert.ok(comment!.startsWith(REJECTED_MARKER));
    assert.match(comment!, /The version 1.9.x is not a supported line/);
    // A second run posts no second comment.
    await checkIssueTool(options, card, 1);
    assert.equal(github.comments.get(1)!.length, 1);
  });

  test('posts no comment for a session of another card or phase', async () => {
    const { options, github } = setup();
    const result = await checkIssueTool(options, issueCard('planning', 'https://github.com/opencrvs/opencrvs-core/issues/1'), 1);
    assert.ok(!result.ok && result.refused);
    assert.equal(github.comments.size, 0);
  });

  test('gives the targets of a correct issue', async () => {
    const { options } = setup();
    const result = await checkIssueTool(options, null, 14194);
    assert.ok(result.ok);
    assert.equal(result.original.head, 'hotfix/14194-20x');
  });
});

describe('nextSteps', () => {
  test('does not open a second pull request for a target that has one, so the step can run again', async () => {
    const { github } = setup();
    github.commits.set('m', { sha: 'm', message: 'Fix', parents: ['p'] });
    github.pulls.push(
      pull({ number: 20, base: 'release/2.0.x', head: 'hotfix/14194-20x', state: 'merged', mergeCommitSha: 'm' }),
      pull({ number: 21, base: 'release/2.1.x', head: 'hotfix/14194-into-21x', state: 'open' }),
    );
    const status = await readHotfixStatus(CONFIG, github, 14194);
    assert.ok('stage' in status);
    assert.deepEqual(nextSteps(status), [
      '2.1.x: #21 is open. Update the branch hotfix/14194-into-21x only if it does not have the fix yet. Do not open a second pull request.',
      'develop: make hotfix/14194-into-develop from origin/develop, run `git cherry-pick -x m`, push it and open the pull request into develop.',
    ]);
  });
});

describe('hotfix_prepare_branch', () => {
  test('makes the original branch as a linked branch of the issue in Building, from the head of the line', async () => {
    const { options, github } = setup();
    const result = await prepareBranchTool(options, issueCard('execute'), { issue: 14194, target: '2.0.x' });
    assert.equal(result.ok, true);
    assert.equal(result.head, 'hotfix/14194-20x');
    assert.deepEqual(result.result, { status: 'created', sha: 'sha-20x' });
    assert.deepEqual(github.calls, ['linked branch hotfix/14194-20x from release/2.0.x for #14194']);
    assert.match(result.next!, /git checkout -B hotfix\/14194-20x origin\/hotfix\/14194-20x$/);
    // A second call changes nothing.
    const again = await prepareBranchTool(options, issueCard('execute'), { issue: 14194, target: '2.0.x' });
    assert.deepEqual(again.result, { status: 'exists', linked: true });
    assert.equal(github.calls.length, 1);
  });

  test('makes a forward branch only in Forward merge, and only for a target of the issue', async () => {
    const { options, github } = setup();
    assert.equal((await prepareBranchTool(options, issueCard('execute'), { issue: 14194, target: 'develop' })).ok, false);
    assert.equal((await prepareBranchTool(options, issueCard('forward-merge'), { issue: 14194, target: '2.0.x' })).ok, false);
    assert.equal((await prepareBranchTool(options, issueCard('forward-merge'), { issue: 14194, target: '1.9.x' })).ok, false);
    assert.equal((await prepareBranchTool(options, issueCard('planning'), { issue: 14194, target: '2.0.x' })).ok, false);
    const develop = await prepareBranchTool(options, issueCard('forward-merge'), { issue: 14194, target: 'develop' });
    assert.equal(develop.head, 'hotfix/14194-into-develop');
    assert.deepEqual(develop.result, { status: 'created', sha: 'sha-develop' });
    assert.deepEqual(github.calls, ['linked branch hotfix/14194-into-develop from develop for #14194']);
  });

  test('tells the agent when a branch exists that GitHub cannot link any more', async () => {
    const { options, github } = setup();
    github.branches.set('hotfix/14194-20x', 'old');
    const result = await prepareBranchTool(options, issueCard('execute'), { issue: 14194, target: '2.0.x' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.result, { status: 'exists', linked: false });
    assert.match(result.message, /Development sidebar/);
    assert.deepEqual(github.calls, []);
  });
});

describe('hotfix_skip_target', () => {
  test('records a skip one time, only from the card in Forward merge', async () => {
    const { options, github } = setup();
    github.commits.set('m', { sha: 'm', message: 'Fix', parents: ['p'] });
    github.pulls.push(pull({ number: 20, base: 'release/2.0.x', head: 'hotfix/14194-20x', state: 'merged', mergeCommitSha: 'm' }));
    const refused = await skipTargetTool(options, issueCard('merging'), { issue: 14194, target: 'develop', reason: 'develop already has the fix.' });
    assert.equal(refused.ok, false);
    const done = await skipTargetTool(options, issueCard('forward-merge'), { issue: 14194, target: 'develop', reason: 'develop already has the fix.' });
    assert.equal(done.ok, true);
    assert.ok(github.comments.get(14194)![0]!.startsWith(skipMarker('develop')));
    await skipTargetTool(options, issueCard('forward-merge'), { issue: 14194, target: 'develop', reason: 'develop already has the fix.' });
    assert.equal(github.comments.get(14194)!.length, 1);
    const unknown = await skipTargetTool(options, issueCard('forward-merge'), { issue: 14194, target: '1.9.x', reason: 'Not a target at all.' });
    assert.equal(unknown.ok, false);
  });
});

describe('hotfix_release', () => {
  test('releases only from a release card in Release, for the line in its title', async () => {
    const { options, github } = setup();
    assert.equal((await releaseTool(options, null, { line: '2.0.x' })).status, 'refused');
    assert.equal((await releaseTool(options, releaseCard('intake'), { line: '2.0.x' })).status, 'refused');
    assert.equal((await releaseTool(options, { ...releaseCard(), board: 'work' }, { line: '2.0.x' })).status, 'refused');
    assert.equal((await releaseTool(options, { ...releaseCard(), issueUrl: ISSUE_URL }, { line: '2.0.x' })).status, 'refused');
    assert.equal((await releaseTool(options, releaseCard('release', 'Release 2.1.x'), { line: '2.0.x' })).status, 'refused');
    assert.deepEqual(github.calls, []);
    const released = await releaseTool(options, releaseCard(), { line: '2.0.x' });
    assert.equal(released.status, 'released');
  });

  test('reads the line of a release card title', () => {
    assert.equal(lineOfReleaseCard('Release 2.0.x'), '2.0.x');
    assert.equal(lineOfReleaseCard('release v2.1.x now'), '2.1.x');
    assert.equal(lineOfReleaseCard('Fix 2.0.x'), null);
  });

  test('opens the release notes again only for a released version of the line of the card', async () => {
    const { options, github, docs } = setup();
    assert.equal((await releaseNotesTool(options, releaseCard(), '2.0.9')).status, 'refused');
    github.tags.add('v2.0.9');
    github.files.set('v2.0.9:CHANGELOG.md', github.files.get('sha-20x:CHANGELOG.md')!);
    assert.equal((await releaseNotesTool(options, releaseCard(), '2.1.5')).status, 'refused');
    assert.equal((await releaseNotesTool(options, releaseCard(), '2.0.9')).status, 'opened');
    assert.equal(docs.pulls.length, 1);
  });
});

describe('the security mode', () => {
  test('checks a security card in the security repository, and sends its pull requests to the embargo repository', async () => {
    const { options, issues, github } = securitySetup();
    const result = await checkIssueTool(options, securityCard('check'), 137);
    assert.ok(result.ok);
    assert.equal(result.security, true);
    assert.equal(result.embargo, true);
    assert.equal(result.codeRepository, 'opencrvs/opencrvs-embargo');
    assert.equal(result.original.head, 'hotfix/137-20x');
    // The rejection comment goes on the security issue, never on opencrvs-core.
    issues.issues.set(138, { number: 138, labels: [], body: null });
    const rejected = await checkIssueTool(options, issueCard('check', 'https://github.com/opencrvs/security/issues/138'), 138);
    assert.ok(!rejected.ok);
    assert.match(rejected.commentUrl ?? '', /^https:\/\/github.com\/opencrvs\/security\/issues\/138/);
    assert.equal(github.comments.size, 0);
  });

  test('brings the embargo line up to date before it makes the branch in the embargo repository, linked to the security issue', async () => {
    const { options, github, embargo } = securitySetup();
    embargo.branches.set('release/2.0.x', 'old-20x');
    const first = await prepareBranchTool(options, securityCard('execute'), { issue: 137, target: '2.0.x' });
    assert.equal(first.ok, false);
    assert.equal(first.sync?.status, 'sync-needed');
    assert.match(first.next!, /git fetch https:\/\/github.com\/opencrvs\/opencrvs-core.git \+refs\/heads\/release\/2.0.x:refs\/remotes\/core\/release\/2.0.x/);
    assert.match(first.next!, /git push --force-with-lease=refs\/heads\/release\/2.0.x:old-20x origin refs\/remotes\/core\/release\/2.0.x:refs\/heads\/release\/2.0.x$/);
    assert.deepEqual(embargo.calls, []);
    // The agent ran the command: the embargo line is now the same as the line in opencrvs-core.
    embargo.branches.set('release/2.0.x', 'sha-20x');
    const second = await prepareBranchTool(options, securityCard('execute'), { issue: 137, target: '2.0.x' });
    assert.equal(second.ok, true);
    assert.equal(second.repository, 'opencrvs/opencrvs-embargo');
    assert.deepEqual(second.result, { status: 'created', sha: 'sha-20x' });
    assert.deepEqual(embargo.calls, ['linked branch hotfix/137-20x from release/2.0.x for opencrvs/security#137']);
    assert.deepEqual(github.calls, []);
    assert.match(second.message, /Never push this fix to opencrvs\/opencrvs-core/);
  });

  test('merges the public line into an embargo line that has a fix of the factory that is not public yet, and keeps that fix', async () => {
    const { options, github, embargo } = securitySetup();
    embargo.branches.set('release/2.0.x', 'old-20x');
    embargo.pulls.push(pull({ number: 3, base: 'release/2.0.x', head: 'hotfix/120-20x', state: 'merged', mergeCommitSha: 'm' }));
    const first = await prepareBranchTool(options, securityCard('execute'), { issue: 137, target: '2.0.x' });
    assert.equal(first.ok, false);
    assert.equal(first.sync?.status, 'merge-needed');
    assert.match(first.message, /#3 \(opencrvs\/security#120\)/);
    assert.match(first.next!, /git checkout --detach old-20x && git merge --no-ff --no-edit -m "Merge release\/2.0.x of opencrvs\/opencrvs-core" refs\/remotes\/core\/release\/2.0.x/);
    assert.match(first.next!, /git push origin HEAD:refs\/heads\/release\/2.0.x$/);
    assert.doesNotMatch(first.next!, /--force/);
    assert.deepEqual(embargo.calls, []);
    // The agent ran the command: the embargo line now has the head of the public line and its own fix.
    embargo.branches.set('release/2.0.x', 'merge-20x');
    embargo.extraCommits.add('sha-20x');
    embargo.contains.set('merge-20x', new Set(['sha-20x', 'old-20x']));
    const second = await prepareBranchTool(options, securityCard('execute'), { issue: 137, target: '2.0.x' });
    assert.equal(second.ok, true);
    assert.equal(second.sync?.status, 'up-to-date');
    assert.deepEqual(second.result, { status: 'created', sha: 'merge-20x' });
    assert.deepEqual(embargo.calls, ['linked branch hotfix/137-20x from release/2.0.x for opencrvs/security#137']);
    // When the public pull request of that fix is merged, the factory replaces the line again.
    embargo.branches.set('release/2.0.x', 'old-20x');
    github.pulls.push(pull({ number: 90, base: 'release/2.0.x', head: 'security/120-20x', state: 'merged' }));
    const free = await prepareBranchTool(options, securityCard('execute'), { issue: 137, target: '2.0.x' });
    assert.equal(free.sync?.status, 'sync-needed');
  });

  test('makes no branch while a sync pull request into the embargo line is open', async () => {
    const { options, embargo } = securitySetup();
    embargo.branches.set('release/2.0.x', 'old-20x');
    embargo.pulls.push(pull({ number: 3, base: 'release/2.0.x', head: 'hotfix/120-20x', state: 'merged', mergeCommitSha: 'm' }));
    const merge = await prepareBranchTool(options, securityCard('execute'), { issue: 137, target: '2.0.x' });
    assert.ok(merge.sync?.status === 'merge-needed');
    assert.equal(merge.sync.syncBranch, 'sync/137-20x-sha-20x');
    // The merge had conflicts: the agent opened a sync pull request with the resolution.
    embargo.pulls.push(pull({ number: 4, base: 'release/2.0.x', head: 'sync/137-20x-sha-20x', state: 'open' }));
    const wait = await prepareBranchTool(options, securityCard('execute'), { issue: 137, target: '2.0.x' });
    assert.equal(wait.ok, false);
    assert.equal(wait.sync?.status, 'sync-pull-request');
    assert.equal(wait.next, undefined);
    assert.match(wait.message, /#4 .* A person must review and merge it first/);
    assert.deepEqual(embargo.calls, []);
  });

  test('keeps a patch for a public repository with no private copy on the security issue, one time', async () => {
    const { options, issues, countryconfig } = securitySetup();
    const card = securityCard('execute');
    const input = { issue: 137, repository: 'opencrvs/opencrvs-countryconfig', base: 'release/2.0.x', patch: PATCH };
    assert.equal((await savePatchTool(options, card, { ...input, repository: 'opencrvs/opencrvs-core' })).ok, false);
    assert.equal((await savePatchTool(options, card, { ...input, base: 'release/9.9.x' })).ok, false);
    assert.equal((await savePatchTool(options, card, { ...input, patch: 'not a patch' })).ok, false);
    assert.equal((await savePatchTool(options, securityCard('planning'), input)).ok, false);
    const saved = await savePatchTool(options, card, input);
    assert.equal(saved.ok, true);
    assert.deepEqual(savedPatches(issues.comments.get(137)!), [{ repository: 'opencrvs/opencrvs-countryconfig', base: 'release/2.0.x', patch: PATCH }]);
    await savePatchTool(options, card, input);
    assert.equal(issues.comments.get(137)!.length, 1);
    assert.deepEqual(countryconfig.calls, []);
    // A public hotfix keeps no patches.
    assert.equal((await savePatchTool(options, issueCard('execute'), { ...input, issue: 14194 })).ok, false);
  });

  test('discloses only from Disclose, only when every pull request in the embargo repository is merged, and records it one time', async () => {
    const { options, issues, embargo, github } = securitySetup();
    embargo.commits.set('m20', { sha: 'm20', message: 'Fix', parents: ['p'] });
    embargo.commits.set('m21', { sha: 'm21', message: 'Fix', parents: ['p'] });
    embargo.commits.set('mdev', { sha: 'mdev', message: 'Merge', parents: ['p', 'q'] });
    embargo.pulls.push(
      pull({ number: 5, base: 'release/2.0.x', head: 'hotfix/137-20x', state: 'merged', mergeCommitSha: 'm20' }),
      pull({ number: 6, base: 'release/2.1.x', head: 'hotfix/137-into-21x', state: 'merged', mergeCommitSha: 'm21' }),
      pull({ number: 7, base: 'develop', head: 'hotfix/137-into-develop', state: 'open' }),
    );
    assert.equal((await discloseTool(options, securityCard('disclosure'), { issue: 137 })).ok, false);
    const early = await discloseTool(options, securityCard('disclose'), { issue: 137 });
    assert.equal(early.ok, false);
    assert.match(early.message, /#7 into develop \(open\)/);
    assert.equal(issues.comments.get(137), undefined);

    embargo.pulls[2] = { ...embargo.pulls[2]!, state: 'merged', mergeCommitSha: 'mdev' };
    await savePatchTool(options, securityCard('execute'), { issue: 137, repository: 'opencrvs/opencrvs-countryconfig', base: 'release/2.0.x', patch: PATCH });
    const disclosed = await discloseTool(options, securityCard('disclose'), { issue: 137 });
    assert.equal(disclosed.ok, true);
    assert.ok(disclosed.commentUrl);
    assert.deepEqual(
      disclosed.targets!.map(target => `${target.repository} ${target.base} ${target.head}`),
      [
        'opencrvs/opencrvs-core release/2.0.x security/137-20x',
        'opencrvs/opencrvs-core release/2.1.x security/137-21x',
        'opencrvs/opencrvs-core develop security/137-develop',
        'opencrvs/opencrvs-countryconfig release/2.0.x security/137-20x',
      ],
    );
    const [original, , develop, countryconfig] = disclosed.targets!;
    assert.equal(original!.title, 'Security fix for 2.0.x');
    assert.match(original!.next, /git fetch https:\/\/github.com\/opencrvs\/opencrvs-embargo.git m20 /);
    assert.match(original!.next, /git cherry-pick m20/);
    assert.match(original!.next, /gh pr create --repo opencrvs\/opencrvs-core --base release\/2.0.x --head security\/137-20x/);
    // The public branch gets one commit with a neutral message, with no text of the embargo repository.
    assert.ok(original!.next.includes(neutralCommitCommand('release/2.0.x', 'Security fix for 2.0.x')));
    assert.ok(original!.next.indexOf('git reset --soft') < original!.next.indexOf('gh pr create'));
    assert.match(develop!.next, /git cherry-pick -m 1 mdev/);
    // A merge commit has the author of the person who merged. The commit takes the author of the head of the pull request.
    assert.ok(develop!.next.includes(neutralCommitCommand('develop', 'Security fix for develop', 'mdev^2')));
    assert.equal(countryconfig!.patchText, PATCH);
    assert.ok(countryconfig!.next.includes(neutralCommitCommand('release/2.0.x', countryconfig!.title)));
    // A second run records the disclosure no second time.
    const again = await discloseTool(options, securityCard('disclose'), { issue: 137 });
    assert.equal(again.ok, true);
    assert.equal(again.commentUrl, undefined);
    assert.equal(issues.comments.get(137)!.filter(body => body.includes(DISCLOSED_MARKER)).length, 1);
    assert.deepEqual(github.calls, []);
  });

  test('refuses to disclose a public hotfix', async () => {
    const { options } = securitySetup();
    const result = await discloseTool(options, issueCard('disclose'), { issue: 14194 });
    assert.equal(result.ok, false);
    assert.match(result.message, /public hotfix/);
  });
});

describe('createHotfixTools', () => {
  test('gives the six tools, and the session decides the card', async () => {
    const { options, github } = setup(issueCard('check', 'https://github.com/opencrvs/opencrvs-core/issues/1'));
    const tools = createHotfixTools(options);
    assert.deepEqual(Object.keys(tools).sort(), ['hotfix_check_issue', 'hotfix_prepare_branch', 'hotfix_release', 'hotfix_release_notes', 'hotfix_skip_target', 'hotfix_status']);
    const result = (await tools.hotfix_check_issue.execute!({ issue: 1 }, {} as never)) as { ok: boolean; commentUrl?: string };
    assert.equal(result.ok, false);
    assert.ok(result.commentUrl);
    assert.equal(github.comments.get(1)?.length, 1);
  });

  test('gives the two tools of the security mode only when it is on', () => {
    const { options } = securitySetup();
    assert.deepEqual(Object.keys(createHotfixTools(options)).sort(), [
      'hotfix_check_issue',
      'hotfix_disclose',
      'hotfix_prepare_branch',
      'hotfix_release',
      'hotfix_release_notes',
      'hotfix_save_patch',
      'hotfix_skip_target',
      'hotfix_status',
    ]);
  });
});
