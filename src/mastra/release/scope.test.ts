import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { expectedDistTag, parseVersion, versionOfReleaseTitle, type Version } from './config.ts';
import { readScope, referencedNumbers, releaseKind, versionFileMismatches } from './scope.ts';
import { chartYaml, CONFIG, dependenciesValues, doneIssue, FakeInfrastructure, FakeReleaseCore, RELEASE_ISSUE, servicesValues, tiltfile } from './test-support.ts';

const v = (text: string): Version => parseVersion(text)!;

describe('the release versions', () => {
  test('reads the version from the title of a release issue', () => {
    assert.equal(versionOfReleaseTitle('Release 2.1.5'), '2.1.5');
    assert.equal(versionOfReleaseTitle('release v2.2.0'), '2.2.0');
    assert.equal(versionOfReleaseTitle('Release 2.1.x'), null);
    assert.equal(versionOfReleaseTitle('Release 2.1.5 and more'), null);
  });

  test('gives the dist-tag that publish-toolkit-to-npm.yml gives', () => {
    const released = ['2.0.8', '2.1.4'].map(v);
    assert.equal(expectedDistTag(v('2.1.5'), released), 'latest');
    assert.equal(expectedDistTag(v('2.0.9'), released), 'v2.0-latest');
    assert.equal(expectedDistTag(v('2.0.7'), released), null);
    assert.equal(expectedDistTag(v('2.2.0'), released), 'latest');
    assert.equal(expectedDistTag(v('1.9.0'), released), 'v1.9-latest');
  });
});

describe('releaseKind', () => {
  const released = ['2.0.8', '2.1.3', '2.1.4'].map(v);

  test('takes the next patch of a line', () => {
    assert.deepEqual(releaseKind(v('2.1.5'), released), { kind: 'patch', previousTag: 'v2.1.4', problem: null });
    assert.equal(releaseKind(v('2.0.9'), released).kind, 'patch');
  });

  test('takes the first release of the next minor or major line', () => {
    assert.equal(releaseKind(v('2.2.0'), released).kind, 'minor');
    assert.equal(releaseKind(v('3.0.0'), released).kind, 'minor');
  });

  test('refuses any other version, and names the next one', () => {
    assert.match(releaseKind(v('2.1.6'), released).problem ?? '', /the next patch is 2\.1\.5/);
    assert.match(releaseKind(v('2.2.1'), released).problem ?? '', /its first release is 2\.2\.0/);
    assert.match(releaseKind(v('2.3.0'), released).problem ?? '', /2\.2\.0 or 3\.0\.0/);
  });
});

describe('referencedNumbers', () => {
  test('finds issue and pull request numbers in a changelog entry', () => {
    assert.deepEqual(referencedNumbers('- Fix. [#14690](https://github.com/o/r/issues/14690) and https://github.com/o/r/pull/14513'), [14690, 14690, 14513]);
    assert.deepEqual(referencedNumbers('- Add an alert.'), []);
  });
});

describe('readScope', () => {
  test('reads a ready patch release, and leaves the release issue out of the tickets', async () => {
    const scope = await readScope(CONFIG, new FakeReleaseCore(), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(scope.kind, 'patch');
    assert.equal(scope.previousTag, 'v2.1.4');
    assert.equal(scope.released, false);
    assert.deepEqual(scope.branch, { name: 'release/2.1.x', head: 'sha-21x', version: '2.1.5' });
    assert.deepEqual(
      scope.tickets.map(ticket => [ticket.number, ticket.done, ticket.inChangelog]),
      [
        [14690, true, true],
        // Its pull request #14513 is in the changelog.
        [14342, true, true],
      ],
    );
    assert.deepEqual(scope.problems, []);
    assert.equal(scope.ready, true);
    assert.deepEqual(scope.changelog.outsideMilestone, [14620]);
    assert.deepEqual(scope.changelog.unlinked, ['Add an alert when a server needs a restart.']);
    assert.ok(scope.notes.some(note => note.includes('#14620')));
    assert.ok(scope.notes.some(note => note.includes('#14690') && note.includes('no linked pull request')));
  });

  test('blocks a ticket that is not Completed on both projects, and names both statuses', async () => {
    const github = new FakeReleaseCore();
    github.issues.set(92, [
      doneIssue(14690),
      doneIssue(14548, { projects: [{ owner: 'opencrvs', number: 4, status: 'Ready for QA' }, { owner: 'opencrvs', number: 14, status: 'Ready to build' }] }),
      doneIssue(14665, { projects: [{ owner: 'opencrvs', number: 4, status: 'Completed' }] }),
    ]);
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(scope.ready, false);
    assert.deepEqual(
      scope.tickets.map(ticket => [ticket.number, ticket.done]),
      [
        [14690, true],
        [14548, false],
        [14665, false],
      ],
    );
    assert.ok(scope.problems.some(problem => problem.includes('#14548') && problem.includes('IET: Ready to build, Core: Ready for QA')));
    assert.ok(scope.problems.some(problem => problem.includes('#14665') && problem.includes('IET: not on the project')));
  });

  test('does not block a ticket that was closed as not planned', async () => {
    const github = new FakeReleaseCore();
    github.issues.set(92, [doneIssue(14690), doneIssue(14100, { state: 'closed', stateReason: 'not_planned', projects: [] })]);
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: null });
    assert.deepEqual(scope.problems, []);
    assert.equal(scope.tickets.find(ticket => ticket.number === 14100)?.dropped, true);
  });

  test('blocks a wrong version, a missing milestone and a missing changelog section', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:package.json', JSON.stringify({ version: '2.1.6' }));
    github.files.set('sha-21x:CHANGELOG.md', '## 2.1.4\n\n- Old.\n');
    github.milestones = [];
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: null });
    assert.deepEqual(scope.problems, [
      'package.json at the head of release/2.1.x has the version 2.1.6, not 2.1.5.',
      'There is no milestone 2.1.5. The tickets of the release are the issues of the milestone 2.1.5.',
      'CHANGELOG.md at the head of release/2.1.x has no section "## 2.1.5". init-release.yml adds it when it starts the release.',
    ]);
  });

  test('reads the release of infrastructure only when the caller gives its client, and adds its problems', async () => {
    const without = await readScope(CONFIG, new FakeReleaseCore(), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(without.infrastructure, null);
    const ready = await readScope(CONFIG, new FakeReleaseCore(), { version: '2.1.5', releaseIssue: RELEASE_ISSUE }, new FakeInfrastructure());
    assert.equal(ready.infrastructure?.draft?.id, 25);
    assert.deepEqual(ready.problems, []);
    const infrastructure = new FakeInfrastructure();
    infrastructure.drafts.clear();
    const blocked = await readScope(CONFIG, new FakeReleaseCore(), { version: '2.1.5', releaseIssue: RELEASE_ISSUE }, infrastructure);
    assert.deepEqual(blocked.problems, ['There is no draft release v2.1.5 in opencrvs/infrastructure. init-release.yml of opencrvs/infrastructure makes it.']);
  });

  test('does not block an empty changelog section or a missing entry: the release pull request adds them', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:CHANGELOG.md', ['# Changelog', '', '## 2.1.5', '', '## 2.1.4', '', '- Old.', ''].join('\n'));
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.deepEqual(scope.problems, []);
    assert.ok(scope.notes.some(note => note.includes('is empty. The release pull request adds the entries')));
    assert.ok(scope.notes.some(note => note.includes('#14690 Ticket 14690 has no entry in the changelog section. The release pull request adds one.')));
  });

  test('reads the release pull request, and leaves it out of the other open pull requests', async () => {
    const github = new FakeReleaseCore();
    const open = { number: 14901, url: 'https://github.com/opencrvs/opencrvs-core/pull/14901', state: 'open' as const, mergeCommit: null };
    github.pulls.set('release-pr/2.1.5→release/2.1.x', [open]);
    github.openPulls.set('release/2.1.x', [
      { number: 14901, url: open.url, title: 'chore: release 2.1.5', head: 'release-pr/2.1.5' },
      { number: 14793, url: 'https://github.com/opencrvs/opencrvs-core/pull/14793', title: 'chore: merge release/2.0.x into release/2.1.x', head: 'forward-merge/20x-into-21x' },
    ]);
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.deepEqual(scope.releasePullRequest.open, open);
    assert.equal(scope.releasePullRequest.reviewed, false);
    assert.deepEqual(
      scope.openPullRequests.map(pull => pull.number),
      [14793],
    );
    // Not reviewed yet does not block Prepare: the release pull request comes after it.
    assert.deepEqual(scope.problems, []);
  });

  test('tells how to start a new line when its branch does not exist', async () => {
    const scope = await readScope(CONFIG, new FakeReleaseCore(), { version: '2.2.0', releaseIssue: null });
    assert.equal(scope.kind, 'minor');
    assert.ok(scope.problems.includes('The branch release/2.2.x does not exist. Cut release/2.2.x from develop and run init-release.yml with 2.2.0.'));
  });

  test('after the release, the tag and the next version on the branch are not problems', async () => {
    const github = new FakeReleaseCore();
    github.tags.add('v2.1.5');
    github.files.set('sha-21x:package.json', JSON.stringify({ version: '2.1.6' }));
    github.files.set('sha-21x:CHANGELOG.md', ['## 2.1.6', '', '## 2.1.5', '', '- Fix. #14690', ''].join('\n'));
    github.files.set('sha-21x:charts/opencrvs-services/Chart.yaml', chartYaml('opencrvs-services', 'v2.1.6'));
    github.files.set('sha-21x:packages/countryconfig-template/Tiltfile', tiltfile('v2.1.6', 'release/2.1.x'));
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(scope.released, true);
    assert.equal(scope.kind, 'patch');
    assert.deepEqual(scope.problems, []);
  });
});

describe('the version files of a release', () => {
  const head = { version: '2.1.5', branch: 'release/2.1.x', head: 'sha-21x' };

  test('blocks the release when a Chart.yaml is still at the previous release, as in 2.1.5', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:charts/dependencies/Chart.yaml', chartYaml('opencrvs-dependencies-chart', 'v2.1.4'));
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(scope.ready, false);
    assert.deepEqual(scope.problems, [
      'The version files at the head of release/2.1.x are not for 2.1.5: charts/dependencies/Chart.yaml version is v2.1.4, not v2.1.5; charts/dependencies/Chart.yaml appVersion is v2.1.4, not v2.1.5. init-release.yml bumps these files when it starts a release. Or a person commits the bump on release/2.1.x.',
    ]);
  });

  test('reads every chart folder, and needs both fields in each Chart.yaml', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:charts/opencrvs-addon/Chart.yaml', ['apiVersion: v2', 'name: opencrvs-addon', 'version: v2.1.5', ''].join('\n'));
    // A folder with no Chart.yaml is not a chart, as in publish-charts.yml.
    github.files.set('sha-21x:charts/templates/README.md', 'Shared templates.');
    assert.deepEqual(await versionFileMismatches(github, head), [{ file: 'charts/opencrvs-addon/Chart.yaml', field: 'appVersion', found: null, expected: 'v2.1.5' }]);
  });

  test('blocks the release when an image tag of the charts is not the version, and ignores the other tags', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:charts/opencrvs-services/values.yaml', servicesValues('v2.1.5', 'v2.1.4'));
    github.files.set('sha-21x:charts/dependencies/values.yaml', dependenciesValues('v2.1.4'));
    assert.deepEqual(await versionFileMismatches(github, head), [
      { file: 'charts/opencrvs-services/values.yaml', field: 'countryconfig.image.tag', found: 'v2.1.4', expected: 'v2.1.5' },
      { file: 'charts/dependencies/values.yaml', field: 'utilities.image.tag', found: 'v2.1.4', expected: 'v2.1.5' },
    ]);
    github.files.set('sha-21x:charts/opencrvs-services/values.yaml', servicesValues('v2.1.4'));
    github.files.set('sha-21x:charts/dependencies/values.yaml', dependenciesValues('v2.1.5'));
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.equal(scope.problems.length, 1);
    assert.match(scope.problems[0] ?? '', /charts\/opencrvs-services\/values\.yaml platform\.tag is v2\.1\.4, not v2\.1\.5; charts\/opencrvs-services\/values\.yaml countryconfig\.image\.tag is v2\.1\.4, not v2\.1\.5\./);
  });

  test('blocks the release when the Tiltfile of countryconfig-template has old defaults', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:packages/countryconfig-template/Tiltfile', tiltfile('v2.1.4', 'release/2.0.x'));
    assert.deepEqual(await versionFileMismatches(github, head), [
      { file: 'packages/countryconfig-template/Tiltfile', field: 'core_images_tag', found: 'v2.1.4', expected: 'v2.1.5' },
      { file: 'packages/countryconfig-template/Tiltfile', field: 'core_ref', found: 'release/2.0.x', expected: 'release/2.1.x' },
    ]);
  });

  test('blocks the release when a version file is not valid YAML', async () => {
    const github = new FakeReleaseCore();
    github.files.set('sha-21x:charts/opencrvs-services/values.yaml', 'platform:\n  tag: [v2.1.5\n');
    assert.deepEqual(
      (await versionFileMismatches(github, head)).map(mismatch => [mismatch.field, mismatch.found]),
      [
        ['platform.tag', '(not valid YAML)'],
        ['countryconfig.image.tag', '(not valid YAML)'],
      ],
    );
  });

  test('does not check the files and the fields that the line does not have, like release/2.0.x', async () => {
    const github = new FakeReleaseCore();
    github.files.delete('sha-21x:packages/countryconfig-template/Tiltfile');
    github.files.set('sha-21x:charts/dependencies/values.yaml', dependenciesValues(null));
    assert.deepEqual(await versionFileMismatches(github, head), []);
    for (const key of [...github.files.keys()].filter(key => key.startsWith('sha-21x:charts/'))) github.files.delete(key);
    assert.deepEqual(await versionFileMismatches(github, head), []);
  });
});
