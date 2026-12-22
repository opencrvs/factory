import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseVersion, type Version } from './config.ts';
import { finishInfrastructure, infrastructureReleaseBody, previousReleaseTag, readInfrastructure } from './infrastructure.ts';
import { CONFIG, FakeInfrastructure, infrastructureVersionFiles } from './test-support.ts';

const v = (text: string): Version => parseVersion(text)!;

describe('readInfrastructure', () => {
  test('is ready on the day of the release: the branch, the versions, the changelog section and the draft are there', async () => {
    const check = await readInfrastructure(CONFIG, new FakeInfrastructure(), { version: '2.1.5' });
    assert.deepEqual(check.problems, []);
    assert.equal(check.repository, 'opencrvs/infrastructure');
    assert.equal(check.tagged, false);
    assert.equal(check.release, null);
    assert.deepEqual(check.draft, { id: 25, name: 'OpenCRVS - v2.1.5' });
    assert.deepEqual(check.branch, { name: 'release/2.1.x', head: 'infra-21x', version: '2.1.5' });
    assert.equal(check.previousTag, 'v2.1.4');
    assert.match(check.changelog ?? '', /^### Improvements/);
  });

  test('stops when the Factory GitHub App cannot read the repository, and reads nothing else', async () => {
    const infrastructure = new FakeInfrastructure();
    infrastructure.canRead = false;
    const check = await readInfrastructure(CONFIG, infrastructure, { version: '2.1.5' });
    assert.equal(check.readable, false);
    assert.equal(check.problems.length, 1);
    assert.match(check.problems[0]!, /cannot read opencrvs\/infrastructure\. A person adds the repository to the installation of the app, with Contents: write/);
  });

  test('names each problem of the branch: its version, the version files, the changelog section and the draft', async () => {
    const infrastructure = new FakeInfrastructure();
    infrastructure.files = new Map([['infra-21x:CHANGELOG.md', '# Changelog\n\n## 2.1.4\n'], ...infrastructureVersionFiles('infra-21x', '2.1.4')]);
    infrastructure.drafts.clear();
    const check = await readInfrastructure(CONFIG, infrastructure, { version: '2.1.5' });
    assert.equal(check.problems.length, 4);
    assert.match(check.problems[0]!, /package\.json at the head of release\/2\.1\.x in opencrvs\/infrastructure has the version 2\.1\.4, not 2\.1\.5/);
    assert.match(check.problems[1]!, /OPENCRVS_CHART_VERSION is v2\.1\.4, not v2\.1\.5/);
    assert.equal(check.versionFiles.length, 4);
    assert.match(check.problems[2]!, /no section "## 2\.1\.5"/);
    assert.match(check.problems[3]!, /no draft release v2\.1\.5/);
  });

  test('stops when the branch does not exist', async () => {
    const infrastructure = new FakeInfrastructure();
    infrastructure.branches.clear();
    const check = await readInfrastructure(CONFIG, infrastructure, { version: '2.1.5' });
    assert.ok(check.problems.some(problem => problem.includes('The branch release/2.1.x does not exist in opencrvs/infrastructure')));
  });

  test('takes an empty changelog section as a note, not a problem', async () => {
    const infrastructure = new FakeInfrastructure();
    infrastructure.files.set('infra-21x:CHANGELOG.md', '# Changelog\n\n## 2.1.5\n\n## 2.1.4\n');
    const check = await readInfrastructure(CONFIG, infrastructure, { version: '2.1.5' });
    assert.deepEqual(check.problems, []);
    assert.ok(check.notes.some(note => note.includes('is empty')));
    assert.match(infrastructureReleaseBody(check), /The infrastructure has no changes of its own in this release\./);
  });

  test('does not check the branch when a person already made the tag, and has no problem when the release is published', async () => {
    const infrastructure = new FakeInfrastructure();
    infrastructure.tags.add('v2.1.5');
    infrastructure.files.set('v2.1.5:CHANGELOG.md', infrastructure.files.get('infra-21x:CHANGELOG.md')!);
    // After the release of core, init-release.yml of infrastructure moved the branch to 2.1.6.
    infrastructure.files.set('infra-21x:package.json', JSON.stringify({ version: '2.1.6' }));
    const tagged = await readInfrastructure(CONFIG, infrastructure, { version: '2.1.5' });
    assert.deepEqual(tagged.problems, []);
    assert.ok(tagged.notes.some(note => note.includes('The tag v2.1.5 exists in opencrvs/infrastructure')));
    infrastructure.releases.set('v2.1.5', { url: 'https://github.com/opencrvs/infrastructure/releases/tag/v2.1.5', body: '' });
    const published = await readInfrastructure(CONFIG, infrastructure, { version: '2.1.5' });
    assert.deepEqual(published.problems, []);
    assert.deepEqual(published.release, { url: 'https://github.com/opencrvs/infrastructure/releases/tag/v2.1.5' });
  });
});

describe('the release of infrastructure', () => {
  test('links the changes since the previous release of the line, or of the line before for X.Y.0', () => {
    assert.equal(previousReleaseTag(v('2.1.5'), ['2.0.8', '2.1.3', '2.1.4', '2.2.0'].map(v)), 'v2.1.4');
    assert.equal(previousReleaseTag(v('2.2.0'), ['2.0.8', '2.1.4'].map(v)), 'v2.1.4');
    assert.equal(previousReleaseTag(v('1.0.0'), []), null);
  });

  test('has the changelog section and the link to all the changes as its notes', () => {
    const body = infrastructureReleaseBody({ repository: 'opencrvs/infrastructure', tag: 'v2.1.5', previousTag: 'v2.1.4', changelog: '### Improvements\n\n- **An alert.** [#473](x)' });
    assert.equal(
      body,
      [
        'Infrastructure for OpenCRVS v2.1.5.',
        '',
        '### Improvements',
        '',
        '- **An alert.** [#473](x)',
        '',
        '**All changes:** https://github.com/opencrvs/infrastructure/compare/v2.1.4...v2.1.5',
      ].join('\n'),
    );
  });

  test('finishInfrastructure tags the head and publishes the draft, and does nothing more the second time', async () => {
    const infrastructure = new FakeInfrastructure();
    const result = await finishInfrastructure(CONFIG, infrastructure, '2.1.5');
    assert.equal(result.status, 'released');
    assert.ok(result.status === 'released');
    assert.equal(result.sha, 'infra-21x');
    assert.equal(result.latest, true);
    assert.deepEqual(infrastructure.calls, ['tag v2.1.5 infra-21x', 'publish 25']);
    assert.equal(infrastructure.published[0]?.name, 'OpenCRVS - v2.1.5');
    const again = await finishInfrastructure(CONFIG, infrastructure, '2.1.5');
    assert.ok(again.status === 'released' && again.alreadyReleased);
    assert.equal(infrastructure.calls.length, 2);
  });

  test('finishInfrastructure tells a person to tag by hand when the branch moved to the next patch', async () => {
    const infrastructure = new FakeInfrastructure();
    infrastructure.files.set('infra-21x:package.json', JSON.stringify({ version: '2.1.6' }));
    const result = await finishInfrastructure(CONFIG, infrastructure, '2.1.5');
    assert.equal(result.status, 'stopped');
    assert.ok(result.status === 'stopped');
    assert.match(result.problems.at(-1)!, /A person tags v2\.1\.5 in opencrvs\/infrastructure on the last commit of release\/2\.1\.x before "chore: update version to"/);
    assert.deepEqual(infrastructure.calls, []);
  });
});
