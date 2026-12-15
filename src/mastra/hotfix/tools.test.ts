import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { HOTFIX_BOARD_KEY } from '../boards/hotfix.ts';
import { REJECTED_MARKER } from './issue.ts';
import { readHotfixStatus, skipMarker } from './status.ts';
import { CONFIG, FakeCore, FakeDocs, pull } from './test-support.ts';
import { checkIssueTool, createHotfixTools, lineOfReleaseCard, nextSteps, prepareBranchTool, releaseNotesTool, releaseTool, skipTargetTool, type BoundCard, type HotfixToolsOptions } from './tools.ts';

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
    phases: { check: 'check', build: 'execute', forwardMerge: 'forward-merge', release: 'release' },
    cardOf: async () => card,
  };
  return { options, github, docs };
}

const issueCard = (stage: string, issueUrl = ISSUE_URL): BoundCard => ({ board: 'hotfix', stage, title: 'Fix the thing', issueUrl });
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
});
