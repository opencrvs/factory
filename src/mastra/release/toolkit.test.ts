import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { CONFIG, FakeInfrastructure, FakeNpm, FakeReleaseCore, tiltfile } from './test-support.ts';
import { publishToolkit, readToolkitStatus } from './toolkit.ts';

const RUN = { id: 7, url: 'https://github.com/opencrvs/opencrvs-core/actions/runs/7', title: 'Publish 2.1.5 from release/2.1.x', createdAt: '2026-12-21T10:00:00Z' };

/** The branch before the publish: the template still pins 2.1.4. */
function beforePublish(): FakeReleaseCore {
  const github = new FakeReleaseCore();
  github.files.set('sha-21x:packages/countryconfig-template/package.json', JSON.stringify({ version: '2.1.4', dependencies: { '@opencrvs/toolkit': '2.1.4' } }));
  return github;
}

describe('readToolkitStatus', () => {
  test('is published when the packages are on npm and the template pins the version', async () => {
    const github = new FakeReleaseCore();
    github.pinCommits = [{ sha: 'sha-pin', message: 'chore: pin @opencrvs/toolkit 2.1.5 in countryconfig-template' }];
    const status = await readToolkitStatus(CONFIG, { github, npm: new FakeNpm() }, '2.1.5');
    assert.equal(status.state, 'published');
    assert.deepEqual(status.distTags, ['latest']);
    assert.equal(status.pinCommit, 'sha-pin');
    assert.equal(status.branchVersion, '2.1.5');
  });

  test('is not started before the publish, and gives the dist-tag of the publish', async () => {
    const status = await readToolkitStatus(CONFIG, { github: beforePublish(), npm: new FakeNpm().withoutRelease() }, '2.1.5');
    assert.equal(status.state, 'not-started');
    assert.equal(status.expectedDistTag, 'latest');
    assert.deepEqual(status.template, { toolkit: '2.1.4', version: '2.1.4' });
  });

  test('follows the run of the version: waiting for the approval, going, failed', async () => {
    const github = beforePublish();
    const npm = new FakeNpm().withoutRelease();
    github.runs = [{ ...RUN, status: 'waiting', conclusion: null }];
    assert.equal((await readToolkitStatus(CONFIG, { github, npm }, '2.1.5')).state, 'waiting-for-approval');
    github.runs = [{ ...RUN, status: 'in_progress', conclusion: null }];
    assert.equal((await readToolkitStatus(CONFIG, { github, npm }, '2.1.5')).state, 'publishing');
    github.runs = [{ ...RUN, status: 'completed', conclusion: 'failure' }];
    github.jobs.set(7, [{ name: 'publish', url: 'https://github.com/opencrvs/opencrvs-core/actions/runs/7/job/1' }]);
    const failed = await readToolkitStatus(CONFIG, { github, npm }, '2.1.5');
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.run?.failedJobs, [{ name: 'publish', url: 'https://github.com/opencrvs/opencrvs-core/actions/runs/7/job/1' }]);
  });

  test('takes only the run of the version', async () => {
    const github = beforePublish();
    github.runs = [{ ...RUN, title: 'Publish 2.1.5-ph1 from release/2.1.x', status: 'waiting', conclusion: null }];
    assert.equal((await readToolkitStatus(CONFIG, { github, npm: new FakeNpm().withoutRelease() }, '2.1.5')).state, 'not-started');
  });

  test('is pin-missing when the packages are on npm but the template does not pin the version', async () => {
    const github = beforePublish();
    github.runs = [{ ...RUN, status: 'completed', conclusion: 'failure' }];
    const status = await readToolkitStatus(CONFIG, { github, npm: new FakeNpm() }, '2.1.5');
    assert.equal(status.state, 'pin-missing');
    assert.match(status.next, /re-runs its failed jobs/);
  });
});

describe('publishToolkit', () => {
  test('starts the workflow on the branch of the line with the version', async () => {
    const github = beforePublish();
    const result = await publishToolkit(CONFIG, { github, npm: new FakeNpm().withoutRelease() }, '2.1.5');
    assert.equal(result.status, 'started');
    assert.deepEqual(github.calls, ['dispatch publish-toolkit-to-npm.yml release/2.1.x {"ref":"release/2.1.x","version":"2.1.5"}']);
  });

  test('starts nothing while a run of the version is going, or when the toolkit is published', async () => {
    const github = beforePublish();
    github.runs = [{ ...RUN, status: 'waiting', conclusion: null }];
    assert.equal((await publishToolkit(CONFIG, { github, npm: new FakeNpm().withoutRelease() }, '2.1.5')).status, 'unchanged');
    const published = new FakeReleaseCore();
    assert.equal((await publishToolkit(CONFIG, { github: published, npm: new FakeNpm() }, '2.1.5')).status, 'unchanged');
    assert.deepEqual([...github.calls, ...published.calls], []);
  });

  test('tells a person to start the workflow when the GitHub App cannot', async () => {
    const github = beforePublish();
    github.dispatch = { ok: false, status: 403, message: 'Resource not accessible by integration' };
    const result = await publishToolkit(CONFIG, { github, npm: new FakeNpm().withoutRelease() }, '2.1.5');
    assert.equal(result.status, 'forbidden');
    assert.ok(result.status === 'forbidden');
    assert.deepEqual(result.inputs, { ref: 'release/2.1.x', version: '2.1.5' });
    assert.match(result.message, /Actions: write/);
  });

  test('starts nothing until people merged the release pull request, and nothing after a change that they did not review', async () => {
    const github = new FakeReleaseCore();
    github.pulls.set('release-pr/2.1.5→release/2.1.x', [{ number: 14901, url: 'https://github.com/opencrvs/opencrvs-core/pull/14901', state: 'open', mergeCommit: null }]);
    const open = await publishToolkit(CONFIG, { github, npm: new FakeNpm().withoutRelease() }, '2.1.5');
    assert.equal(open.status, 'stopped');
    assert.match(open.message, /#14901/);
    github.pulls.set('release-pr/2.1.5→release/2.1.x', [{ number: 14900, url: 'https://github.com/opencrvs/opencrvs-core/pull/14900', state: 'merged', mergeCommit: 'sha-merge' }]);
    github.comparisons.set('sha-merge...sha-21x', { status: 'ahead', aheadBy: 1, commits: [], files: ['CHANGELOG.md'] });
    const changed = await publishToolkit(CONFIG, { github, npm: new FakeNpm().withoutRelease() }, '2.1.5');
    assert.equal(changed.status, 'stopped');
    assert.match(changed.message, /changed after the release pull request #14900 merged \(CHANGELOG\.md\)/);
    assert.deepEqual(github.calls, []);
  });

  test('publishes nothing while the release of infrastructure has a problem, which would stop the tag after it', async () => {
    const infrastructure = new FakeInfrastructure();
    infrastructure.files.set('infra-21x:package.json', JSON.stringify({ version: '2.1.4' }));
    const github = beforePublish();
    const blocked = await publishToolkit(CONFIG, { github, npm: new FakeNpm().withoutRelease(), infrastructure }, '2.1.5');
    assert.ok(blocked.status === 'stopped');
    assert.match(blocked.message, /opencrvs\/infrastructure has the version 2\.1\.4, not 2\.1\.5/);
    assert.deepEqual(github.calls, []);
    // With the infrastructure ready, it starts.
    assert.equal((await publishToolkit(CONFIG, { github: beforePublish(), npm: new FakeNpm().withoutRelease(), infrastructure: new FakeInfrastructure() }, '2.1.5')).status, 'started');
  });

  test('stops when the branch is not at the version', async () => {
    const github = beforePublish();
    github.files.set('sha-21x:package.json', JSON.stringify({ version: '2.1.4' }));
    const result = await publishToolkit(CONFIG, { github, npm: new FakeNpm().withoutRelease() }, '2.1.5');
    assert.equal(result.status, 'stopped');
    assert.deepEqual(github.calls, []);
  });

  test('stops when a version file of the branch is not at the version: the toolkit takes the Tiltfile to npm', async () => {
    const github = beforePublish();
    github.files.set('sha-21x:packages/countryconfig-template/Tiltfile', tiltfile('v2.1.4', 'release/2.1.x'));
    const result = await publishToolkit(CONFIG, { github, npm: new FakeNpm().withoutRelease() }, '2.1.5');
    assert.equal(result.status, 'stopped');
    assert.match(result.message, /packages\/countryconfig-template\/Tiltfile core_images_tag is v2\.1\.4, not v2\.1\.5/);
    assert.deepEqual(github.calls, []);
  });
});
