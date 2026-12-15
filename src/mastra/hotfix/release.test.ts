import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { addPatchNotes, changelogAnchor, changelogSection, openReleaseNotesPullRequest, patchNotesBlock, releaseLine } from './release.ts';
import { CONFIG, FakeCore, FakeDocs, pull } from './test-support.ts';

describe('changelogSection', () => {
  test('gives the text of the section, without its heading', () => {
    const changelog = '# Changelog\n\n## 2.2.0 Release Candidate\n\n- New.\n\n## 2.0.9\n\n### Bug fixes\n\n- Fix.\n\n## 2.0.8\n\n- Old.\n';
    assert.equal(changelogSection(changelog, '2.0.9'), '### Bug fixes\n\n- Fix.');
    assert.equal(changelogSection(changelog, '2.2.0'), '- New.');
    assert.equal(changelogSection(changelog, '2.0.8'), '- Old.');
  });

  test('is empty for an empty section and null for a missing one', () => {
    assert.equal(changelogSection('## 2.0.9\n\n## 2.0.8\n- Old.', '2.0.9'), '');
    assert.equal(changelogSection('## 2.0.8\n- Old.', '2.0.9'), null);
    // 2.0.90 is not 2.0.9.
    assert.equal(changelogSection('## 2.0.90\n- Other.', '2.0.9'), null);
  });

  test('gives the anchor that GitHub gives the heading', () => {
    assert.equal(changelogAnchor('2.0.9'), '209');
  });
});

describe('releaseLine', () => {
  test('tags the head of release/2.0.x as v2.0.9, publishes the draft with the notes and opens the release notes pull request', async () => {
    const github = new FakeCore();
    const docs = new FakeDocs();
    const result = await releaseLine(CONFIG, github, docs, { line: '2.0.x' });
    assert.equal(result.status, 'released');
    assert.ok(result.status === 'released');
    assert.equal(result.tag, 'v2.0.9');
    assert.equal(result.sha, 'sha-20x');
    assert.deepEqual(github.calls, ['tag v2.0.9 sha-20x', 'publish 7']);
    assert.deepEqual(github.published, [
      {
        id: 7,
        tag: 'v2.0.9',
        name: 'OpenCRVS - v2.0.9',
        body: '### Bug fixes\n\n- Fixes the thing. [#14194](https://github.com/opencrvs/opencrvs-core/issues/14194)',
        // 2.0.x is not the newest supported line.
        latest: false,
      },
    ]);
    assert.equal(result.releaseNotes.status, 'opened');
    assert.equal(docs.pulls.length, 1);
  });

  test('marks the release as latest only for the newest supported line', async () => {
    const github = new FakeCore();
    github.files.set('sha-21x:package.json', JSON.stringify({ version: '2.1.5' }));
    github.files.set('sha-21x:CHANGELOG.md', '## 2.1.5\n\n### Bug fixes\n\n- Fix.\n');
    github.drafts.set('v2.1.5', { id: 8, name: 'OpenCRVS - v2.1.5' });
    const result = await releaseLine(CONFIG, github, new FakeDocs(), { line: '2.1.x' });
    assert.equal(result.status, 'released');
    assert.equal(github.published[0]?.latest, true);
  });

  test('stops with a message when the tag exists, and changes nothing', async () => {
    const github = new FakeCore();
    github.tags.add('v2.0.9');
    const result = await releaseLine(CONFIG, github, new FakeDocs(), { line: '2.0.x' });
    assert.equal(result.status, 'stopped');
    assert.ok(result.status === 'stopped');
    assert.match(result.problems.join(), /The tag v2.0.9 already exists/);
    assert.deepEqual(github.calls, []);
  });

  test('stops when there is no draft release, or when the CHANGELOG.md section is empty, and names every problem', async () => {
    const github = new FakeCore();
    github.drafts.clear();
    github.files.set('sha-20x:CHANGELOG.md', '# Changelog\n\n## 2.0.9\n\n## 2.0.8\n\n- Old.\n');
    const result = await releaseLine(CONFIG, github, new FakeDocs(), { line: '2.0.x' });
    assert.ok(result.status === 'stopped');
    assert.equal(result.problems.length, 2);
    assert.match(result.problems[0]!, /no draft release v2.0.9/);
    assert.match(result.problems[1]!, /"## 2.0.9" of CHANGELOG.md .* is empty/);
    assert.deepEqual(github.calls, []);
  });

  test('stops for a line that is not supported, and for a version that is not on the line', async () => {
    const github = new FakeCore();
    assert.equal((await releaseLine(CONFIG, github, new FakeDocs(), { line: '1.9.x' })).status, 'stopped');
    github.files.set('sha-20x:package.json', JSON.stringify({ version: '2.1.0' }));
    const result = await releaseLine(CONFIG, github, new FakeDocs(), { line: '2.0.x' });
    assert.ok(result.status === 'stopped');
    assert.match(result.problems[0]!, /2.1.0, which is not on the line 2.0.x/);
    assert.deepEqual(github.calls, []);
  });

  test('asks for a confirmation while original hotfix pull requests into the line are open', async () => {
    const github = new FakeCore();
    github.pulls.push(
      pull({ number: 30, base: 'release/2.0.x', head: 'hotfix/31-20x' }),
      // Other pull requests into the line do not count.
      pull({ number: 32, base: 'release/2.0.x', head: 'some-branch' }),
    );
    const asked = await releaseLine(CONFIG, github, new FakeDocs(), { line: '2.0.x' });
    assert.ok(asked.status === 'needs-confirmation');
    assert.deepEqual(
      asked.pullRequests.map(entry => entry.number),
      [30],
    );
    assert.deepEqual(github.calls, []);
    const confirmed = await releaseLine(CONFIG, github, new FakeDocs(), { line: '2.0.x', confirmOpenPullRequests: true });
    assert.equal(confirmed.status, 'released');
  });
});

describe('the release notes', () => {
  const block = patchNotesBlock(CONFIG, '2.0.9', '### Bug fixes\n\n- Fix.');

  test('put the patch under its minor version, with the headings two levels down and a link to the CHANGELOG.md section', () => {
    assert.equal(
      block,
      '#### v2.0.9\n\n##### Bug fixes\n\n- Fix.\n\n**Core changelog:** [**https://github.com/opencrvs/opencrvs-core/blob/v2.0.9/CHANGELOG.md#209**](https://github.com/opencrvs/opencrvs-core/blob/v2.0.9/CHANGELOG.md#209)\n',
    );
    const text = '### v2.1\n\n* New.\n\n***\n\n### v2.0\n\n#### Improvements\n\n* Faster.\n\n***\n\n### v1.9\n\n* Old.\n';
    const changed = addPatchNotes(text, '2.0.9', block);
    assert.equal(
      changed,
      '### v2.1\n\n* New.\n\n***\n\n### v2.0\n\n#### Improvements\n\n* Faster.\n\n' + block.trimEnd() + '\n\n***\n\n### v1.9\n\n* Old.\n',
    );
  });

  test('put a newer patch above the older patches, and do not add a patch two times', () => {
    const first = addPatchNotes('### v2.0\n\n* Faster.\n', '2.0.9', block)!;
    const second = addPatchNotes(first, '2.0.10', patchNotesBlock(CONFIG, '2.0.10', '- Other.'))!;
    assert.ok(second.indexOf('#### v2.0.10') < second.indexOf('#### v2.0.9'));
    assert.equal(addPatchNotes(first, '2.0.9', block), null);
    assert.equal(addPatchNotes('### v2.1\n\n* New.\n', '2.0.9', block), null);
  });

  test('change each file that has the minor version, and open one pull request that a second run does not open again', async () => {
    const docs = new FakeDocs();
    const first = await openReleaseNotesPullRequest(CONFIG, docs, { version: '2.0.9', notes: '### Bug fixes\n\n- Fix.' });
    assert.deepEqual(first, {
      status: 'opened',
      url: 'https://github.com/opencrvs/documentation/pull/100',
      files: ['v2.0.0/releases/release-notes.md', 'v2.1.0/releases/release-notes.md'],
    });
    assert.deepEqual(docs.calls, [
      'branch release-notes/v2.0.9 from docs-sha',
      'write release-notes/v2.0.9 v2.0.0/releases/release-notes.md',
      'write release-notes/v2.0.9 v2.1.0/releases/release-notes.md',
      'pull release-notes/v2.0.9',
    ]);
    assert.equal(docs.pulls[0]?.base, 'master');
    const again = await openReleaseNotesPullRequest(CONFIG, docs, { version: '2.0.9', notes: '### Bug fixes\n\n- Fix.' });
    assert.deepEqual(again, { status: 'updated', url: 'https://github.com/opencrvs/documentation/pull/100', files: [] });
    assert.equal(docs.pulls.length, 1);
  });

  test('give the error instead of a throw', async () => {
    const docs = new FakeDocs();
    docs.defaultBranch = async () => {
      throw new Error('Not Found');
    };
    assert.deepEqual(await openReleaseNotesPullRequest(CONFIG, docs, { version: '2.0.9', notes: '- Fix.' }), { status: 'failed', message: 'Not Found' });
  });
});
