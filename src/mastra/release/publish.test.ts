import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { FakeDocs } from '../hotfix/test-support.ts';
import { closeMilestone, publishVersion, releasedMarker } from './publish.ts';
import { chartYaml, CONFIG, doneIssue, FakeInfrastructure, FakeNpm, FakeReleaseCore, RELEASE_ISSUE } from './test-support.ts';

const clients = (github = new FakeReleaseCore(), npm = new FakeNpm(), docs = new FakeDocs(), infrastructure = new FakeInfrastructure()) => ({ github, npm, docs, infrastructure });

describe('publishVersion', () => {
  test('tags the head, publishes the draft with the changelog section, closes the done tickets and the milestone, and opens the release notes pull request', async () => {
    const github = new FakeReleaseCore();
    const docs = new FakeDocs();
    const result = await publishVersion(CONFIG, clients(github, new FakeNpm(), docs), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(result.status, 'released');
    assert.ok(result.status === 'released');
    assert.equal(result.tag, 'v2.1.5');
    assert.equal(result.sha, 'sha-21x');
    // v2.2.0-beta is not a release, so 2.1.5 is the latest release.
    assert.equal(result.latest, true);
    assert.equal(result.alreadyReleased, false);
    assert.deepEqual(github.calls, [
      'tag v2.1.5 sha-21x',
      'publish 15',
      'comment #14690',
      'close #14690',
      'comment #14342',
      'close #14342',
      'close milestone 92',
    ]);
    assert.match(github.published[0]?.body ?? '', /^### Bug fixes\n\n- Time field fills in 01:00/);
    assert.equal(github.published[0]?.name, 'OpenCRVS - v2.1.5');
    assert.match(github.comments.get(14690)?.[0] ?? '', /Released in OpenCRVS \[v2\.1\.5\]\(https:\/\/github\.com\/opencrvs\/opencrvs-core\/releases\/tag\/v2\.1\.5\)/);
    // The release issue stays open: a person closes it after Follow-up.
    assert.equal(github.issues.get(92)?.find(issue => issue.number === RELEASE_ISSUE)?.state, 'open');
    assert.deepEqual(result.milestone.closed, [14690, 14342]);
    assert.equal(result.milestone.status, 'closed');
    assert.equal(result.releaseNotes.status, 'opened');
    assert.match(docs.pulls[0]?.body ?? '', /released it from the release board/);
  });

  test('tags and publishes the release of infrastructure with the release of core', async () => {
    const infrastructure = new FakeInfrastructure();
    const result = await publishVersion(CONFIG, clients(new FakeReleaseCore(), new FakeNpm(), new FakeDocs(), infrastructure), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(result.status === 'released');
    assert.deepEqual(infrastructure.calls, ['tag v2.1.5 infra-21x', 'publish 25']);
    assert.deepEqual(result.infrastructure, {
      status: 'released',
      tag: 'v2.1.5',
      sha: 'infra-21x',
      releaseUrl: 'https://github.com/opencrvs/infrastructure/releases/tag/v2.1.5',
      latest: true,
      alreadyReleased: false,
    });
    assert.equal(infrastructure.published[0]?.name, 'OpenCRVS - v2.1.5');
    assert.match(infrastructure.published[0]?.body ?? '', /^Infrastructure for OpenCRVS v2\.1\.5\.\n\n### Improvements\n/);
    assert.match(infrastructure.published[0]?.body ?? '', /compare\/v2\.1\.4\.\.\.v2\.1\.5$/);
  });

  test('tags infrastructure first: when GitHub refuses its tag, nothing is tagged', async () => {
    const github = new FakeReleaseCore();
    const infrastructure = new FakeInfrastructure();
    infrastructure.tagError = Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
    const result = await publishVersion(CONFIG, clients(github, new FakeNpm(), new FakeDocs(), infrastructure), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(result.status === 'stopped');
    assert.match(result.problems[0]!, /GitHub refused the tag v2\.1\.5 in opencrvs\/infrastructure \(403\): the Factory GitHub App needs Contents: write there\. Nothing is tagged\./);
    assert.deepEqual(github.calls, []);
    assert.deepEqual(infrastructure.calls, []);
  });

  test('stops before the tag when the release of infrastructure has a problem', async () => {
    const github = new FakeReleaseCore();
    const infrastructure = new FakeInfrastructure();
    infrastructure.canRead = false;
    const unreadable = await publishVersion(CONFIG, clients(github, new FakeNpm(), new FakeDocs(), infrastructure), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(unreadable.status === 'stopped' && unreadable.problems.some(problem => problem.includes('cannot read opencrvs/infrastructure')));
    assert.deepEqual(github.calls, []);
  });

  test('a second call after the release of core finishes the release of infrastructure', async () => {
    const github = new FakeReleaseCore();
    github.releases.set('v2.1.5', { url: 'https://github.com/opencrvs/opencrvs-core/releases/tag/v2.1.5', body: 'Notes' });
    const infrastructure = new FakeInfrastructure();
    const result = await publishVersion(CONFIG, clients(github, new FakeNpm(), new FakeDocs(), infrastructure), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(result.status === 'released' && result.alreadyReleased);
    assert.equal(result.infrastructure.status, 'released');
    assert.deepEqual(infrastructure.calls, ['tag v2.1.5 infra-21x', 'publish 25']);
  });

  test('stops before the tag when a ticket is not done', async () => {
    const github = new FakeReleaseCore();
    github.issues.get(92)!.push(doneIssue(14548, { projects: [{ owner: 'opencrvs', number: 4, status: 'Ready for QA' }, { owner: 'opencrvs', number: 14, status: 'Completed' }] }));
    const result = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(result.status, 'stopped');
    assert.ok(result.status === 'stopped' && result.problems.some(problem => problem.includes('#14548')));
    assert.deepEqual(github.calls, []);
  });

  test('stops before the tag when a Chart.yaml is not at the version, because publish-charts.yml fails on the tag', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:charts/opencrvs-services/Chart.yaml', chartYaml('opencrvs-services', 'v2.1.4'));
    const result = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(result.status === 'stopped' && result.problems.some(problem => problem.includes('charts/opencrvs-services/Chart.yaml version is v2.1.4, not v2.1.5')));
    assert.deepEqual(github.calls, []);
  });

  test('stops before the tag until people merged the release pull request', async () => {
    const github = new FakeReleaseCore();
    github.pulls.set('release-pr/2.1.5→release/2.1.x', [{ number: 14901, url: 'https://github.com/opencrvs/opencrvs-core/pull/14901', state: 'open', mergeCommit: null }]);
    const open = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(open.status === 'stopped' && open.problems.some(problem => problem.includes('The release pull request #14901') && problem.includes('is open')));
    github.pulls.clear();
    const none = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(none.status === 'stopped' && none.problems.some(problem => problem.includes('No release pull request of 2.1.5 is merged')));
    assert.deepEqual(github.calls, []);
  });

  test('tags only what people reviewed: a change after the release pull request stops the release, the pin of the toolkit does not', async () => {
    const github = new FakeReleaseCore();
    github.comparisons.set('sha-merge...sha-21x', {
      status: 'ahead',
      aheadBy: 1,
      commits: [{ sha: 'sha-21x', message: 'chore: pin @opencrvs/toolkit 2.1.5 in countryconfig-template' }],
      files: ['packages/countryconfig-template/package.json', 'packages/countryconfig-template/pnpm-lock.yaml'],
    });
    github.pulls.set('release-pr/2.1.5→release/2.1.x', [{ number: 14900, url: 'https://github.com/opencrvs/opencrvs-core/pull/14900', state: 'merged', mergeCommit: 'sha-merge' }]);
    assert.equal((await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE })).status, 'released');

    const changed = new FakeReleaseCore();
    changed.comparisons.set('sha-merge...sha-21x', { status: 'ahead', aheadBy: 2, commits: [], files: ['packages/countryconfig-template/package.json', 'packages/events/src/index.ts'] });
    changed.pulls.set('release-pr/2.1.5→release/2.1.x', [{ number: 14900, url: 'https://github.com/opencrvs/opencrvs-core/pull/14900', state: 'merged', mergeCommit: 'sha-merge' }]);
    const result = await publishVersion(CONFIG, clients(changed), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(result.status === 'stopped' && result.problems.some(problem => /changed after the release pull request #14900 merged \(packages\/events\/src\/index\.ts\)/.test(problem)));
    assert.deepEqual(changed.calls, []);
  });

  test('stops before the tag when the changelog section is empty', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:CHANGELOG.md', ['# Changelog', '', '## 2.1.5', '', '## 2.1.4', '', '- Old.', ''].join('\n'));
    const result = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(result.status === 'stopped' && result.problems.some(problem => problem.includes('is empty')));
    assert.deepEqual(github.calls, []);
  });

  test('stops before the tag when the toolkit is not published and pinned', async () => {
    const github = new FakeReleaseCore();
    const result = await publishVersion(CONFIG, clients(github, new FakeNpm().withoutRelease()), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(result.status, 'stopped');
    assert.ok(result.status === 'stopped' && result.problems.some(problem => problem.includes('The toolkit 2.1.5 is not published')));
    assert.deepEqual(github.calls, []);
  });

  test('stops when there is no draft release', async () => {
    const github = new FakeReleaseCore();
    github.drafts.clear();
    const result = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(result.status, 'stopped');
    assert.deepEqual(github.calls, []);
  });

  test('asks for a confirmation while pull requests into the branch are open', async () => {
    const github = new FakeReleaseCore();
    github.openPulls.set('release/2.1.x', [{ number: 14800, url: 'https://github.com/opencrvs/opencrvs-core/pull/14800', title: 'Fix more', head: 'ocrvs-1' }]);
    const asked = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(asked.status, 'needs-confirmation');
    assert.deepEqual(github.calls, []);
    const confirmed = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE, confirmOpenPullRequests: true });
    assert.equal(confirmed.status, 'released');
  });

  test('marks a patch of an older line as not the latest release', async () => {
    const github = new FakeReleaseCore();
    github.tags.add('v2.2.0');
    const result = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(result.status === 'released');
    assert.equal(result.latest, false);
  });

  test('a second call after the release only finishes the milestone, and comments one time on each ticket', async () => {
    const github = new FakeReleaseCore();
    await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    // A person reopens a ticket, so the milestone has an open ticket again.
    github.issues.get(92)![0]!.state = 'open';
    github.calls = [];
    const again = await publishVersion(CONFIG, clients(github), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.ok(again.status === 'released');
    assert.equal(again.alreadyReleased, true);
    assert.deepEqual(github.calls, ['close #14690']);
    assert.equal(github.comments.get(14690)?.length, 1);
  });
});

describe('closeMilestone', () => {
  const input = { version: '2.1.5', tag: 'v2.1.5', releaseUrl: 'https://github.com/opencrvs/opencrvs-core/releases/tag/v2.1.5', releaseIssue: RELEASE_ISSUE };

  test('keeps a ticket that is not done and the milestone open', async () => {
    const github = new FakeReleaseCore();
    github.issues.get(92)!.push(doneIssue(14665, { projects: [{ owner: 'opencrvs', number: 4, status: 'In Development' }] }));
    const result = await closeMilestone(CONFIG, github, input);
    assert.equal(result.status, 'open');
    assert.deepEqual(result.closed, [14690, 14342]);
    assert.deepEqual(
      result.leftOpen.map(entry => entry.number),
      [14665],
    );
    assert.ok(!github.calls.includes('close milestone 92'));
  });

  test('never closes a pull request of the milestone', async () => {
    const github = new FakeReleaseCore();
    github.milestonePulls.set(92, [{ number: 14800, url: 'https://github.com/opencrvs/opencrvs-core/pull/14800' }]);
    const result = await closeMilestone(CONFIG, github, input);
    assert.equal(result.status, 'closed');
    assert.deepEqual(result.openPullRequests, [{ number: 14800, url: 'https://github.com/opencrvs/opencrvs-core/pull/14800' }]);
    assert.ok(!github.calls.some(call => call.includes('14800')));
  });

  test('does not comment again on a ticket that has the release comment', async () => {
    const github = new FakeReleaseCore();
    github.comments.set(14690, [`Released. ${releasedMarker('v2.1.5')}`]);
    await closeMilestone(CONFIG, github, input);
    assert.ok(!github.calls.includes('comment #14690'));
    assert.ok(github.calls.includes('close #14690'));
  });

  test('has nothing to close without a milestone', async () => {
    const github = new FakeReleaseCore();
    github.milestones = [];
    assert.equal((await closeMilestone(CONFIG, github, input)).status, 'no-milestone');
  });
});
