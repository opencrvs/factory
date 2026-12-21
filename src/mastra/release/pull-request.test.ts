import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { changelogSection } from '../hotfix/release.ts';
import { addChangelogEntries, checkEntries, entryWords, longEntries, mergedPullRequests, prepareReleasePullRequest, type ChangelogEntry } from './pull-request.ts';
import { readScope } from './scope.ts';
import { CHANGELOG_215, CONFIG, doneIssue, FakeReleaseCore, RELEASE_ISSUE } from './test-support.ts';

const ENTRY_14700: ChangelogEntry = {
  subsection: 'Bug fixes',
  text: '**The search shows the records of a new office again.** [#14700](https://github.com/opencrvs/opencrvs-core/issues/14700)',
};

/** An entry of 68 words, as people wrote some of the entries of 2.1.5. */
const LONG_TEXT = `Store the signature that an administrator attaches when they create a user. ${'Before, the client did not upload the file. '.repeat(7)}`.trim();

/** A fake core whose milestone has a third done ticket, #14700, with no changelog entry, and no release pull request yet. */
function coreWithMissingEntry(): FakeReleaseCore {
  const github = new FakeReleaseCore();
  github.issues.get(92)!.push(doneIssue(14700, { title: 'Fix #13000 search' }));
  github.pulls.clear();
  return github;
}

const input = (overrides: Partial<Parameters<typeof prepareReleasePullRequest>[2]> = {}) => ({ version: '2.1.5', releaseIssue: RELEASE_ISSUE, entries: [], skipped: [], ...overrides });

/** The issue numbers that a text closes, for Factory and GitHub: a closing keyword and then the number. */
function closingReferences(text: string): string[] {
  return [...text.matchAll(/(?<![\w/#])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+((?:[\w.-]+\/[\w.-]+)?#\d+)/gi)].map(match => match[1]!);
}

describe('addChangelogEntries', () => {
  test('adds an entry at the end of its subsection and changes no other line', () => {
    const changed = addChangelogEntries(CHANGELOG_215, '2.1.5', [ENTRY_14700])!;
    const section = changelogSection(changed, '2.1.5')!;
    const lines = section.split('\n');
    assert.equal(lines[lines.length - 1], `- ${ENTRY_14700.text}`);
    // Each line of the old changelog is still there, in the same order.
    const old = CHANGELOG_215.split('\n').filter(line => line.trim() !== '');
    const kept = changed.split('\n').filter(line => line.trim() !== '' && line !== `- ${ENTRY_14700.text}`);
    assert.deepEqual(kept, old);
    // The next section still has a blank line before it.
    assert.match(changed, /\[#14700\][^\n]*\n\n## 2\.1\.4/);
  });

  test('adds a missing subsection in the order Security, Breaking changes, Improvements, Bug fixes', () => {
    const changed = addChangelogEntries(CHANGELOG_215, '2.1.5', [
      { subsection: 'Improvements', text: 'Faster search. [#14701](https://github.com/opencrvs/opencrvs-core/issues/14701)' },
      { subsection: 'Breaking changes', text: 'Rename `foo`. [#14702](https://github.com/opencrvs/opencrvs-core/issues/14702)' },
    ])!;
    const headings = changelogSection(changed, '2.1.5')!
      .split('\n')
      .filter(line => line.startsWith('### '));
    assert.deepEqual(headings, ['### Breaking changes', '### Improvements', '### Bug fixes']);
    assert.match(changed, /### Breaking changes\n\n- Rename `foo`\. [^\n]+\n\n### Improvements\n\n- Faster search\./);
  });

  test('fills an empty section, and returns null when the version has no section', () => {
    const empty = ['# Changelog', '', '## 2.1.5', '', '## 2.1.4', '', '- Old.', ''].join('\n');
    const changed = addChangelogEntries(empty, '2.1.5', [ENTRY_14700])!;
    assert.equal(changed, ['# Changelog', '', '## 2.1.5', '', '### Bug fixes', '', `- ${ENTRY_14700.text}`, '', '## 2.1.4', '', '- Old.', ''].join('\n'));
    assert.equal(addChangelogEntries(empty, '2.1.6', [ENTRY_14700]), null);
  });
});

describe('checkEntries', () => {
  test('needs an entry or a reason for each done ticket with no entry, and nothing else', async () => {
    const github = coreWithMissingEntry();
    const scope = await readScope(CONFIG, github, { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    assert.deepEqual(checkEntries(CONFIG, scope, [ENTRY_14700], []), []);
    assert.deepEqual(checkEntries(CONFIG, scope, [], [{ ticket: 14700, reason: 'A change of CI only.' }]), []);
    assert.match(checkEntries(CONFIG, scope, [], []).join('\n'), /#14700 Fix #13000 search has no entry/);
    assert.match(checkEntries(CONFIG, scope, [], [{ ticket: 14700, reason: ' ' }]).join('\n'), /give the reason/);
    assert.match(checkEntries(CONFIG, scope, [ENTRY_14700], [{ ticket: 14690, reason: 'x' }]).join('\n'), /Skipped #14690: it is not a done ticket with no entry/);
  });

  test('refuses a Security entry, an entry with no link, and an entry for another ticket', async () => {
    const scope = await readScope(CONFIG, coreWithMissingEntry(), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    const problems = (entry: ChangelogEntry) => checkEntries(CONFIG, scope, [entry], [{ ticket: 14700, reason: 'x' }]).join('\n');
    assert.match(problems({ ...ENTRY_14700, subsection: 'Security' as never }), /Only people write the Security subsection/);
    assert.match(problems({ ...ENTRY_14700, text: 'The search works again. #14700' }), /end the entry with the link/);
    assert.match(problems({ ...ENTRY_14700, text: `- ${ENTRY_14700.text}` }), /The tool adds the bullet/);
    assert.match(problems({ ...ENTRY_14700, text: `First line.\n${ENTRY_14700.text}` }), /one line/);
    assert.match(problems({ ...ENTRY_14700, text: 'Other. [#14111](https://github.com/opencrvs/opencrvs-core/issues/14111)' }), /#14111 is not a ticket of the milestone 2\.1\.5/);
    assert.match(problems({ ...ENTRY_14700, text: 'Again. [#14690](https://github.com/opencrvs/opencrvs-core/issues/14690)' }), /#14690 already has an entry/);
  });

  test('needs a bold lead and at most 60 words without the link, as the opencrvs-changelog skill says', async () => {
    const scope = await readScope(CONFIG, coreWithMissingEntry(), { version: '2.1.5', releaseIssue: RELEASE_ISSUE });
    const problems = (text: string) => checkEntries(CONFIG, scope, [{ ...ENTRY_14700, text }], []).join('\n');
    const link = '[#14700](https://github.com/opencrvs/opencrvs-core/issues/14700)';
    assert.match(problems(`The search works again. ${link}`), /bold lead/);
    assert.match(problems(`**The signature of a new user is saved.** ${LONG_TEXT} ${link}`), /it has 76 words\. Write at most 60 words/);
    assert.equal(problems(`**The search works again.** It shows the records of a new office. **Action:** none. ${link}`), '');
  });
});

describe('the length of the entries', () => {
  test('counts the words without the bullet and the links', () => {
    assert.equal(entryWords('- **An empty time field stays empty.** It shows "Required". [#14690](https://github.com/opencrvs/opencrvs-core/issues/14690)'), 9);
    assert.equal(entryWords('Run `npx @opencrvs/toolkit upgrade` — then restart.'), 6);
  });

  test('lists the entries of a section that have more than 60 words', () => {
    const section = ['### Bug fixes', '', `- ${ENTRY_14700.text}`, `- ${LONG_TEXT} [#14350](https://github.com/opencrvs/opencrvs-core/issues/14350)`, ''].join('\n');
    const long = longEntries(section);
    assert.equal(long.length, 1);
    assert.match(long[0]!.entry, /^Store the signature/);
    assert.ok(long[0]!.words > 60);
  });
});

describe('prepareReleasePullRequest', () => {
  test('commits the missing entries on release-pr/X.Y.Z from the head of the branch, and gives the command that opens the pull request', async () => {
    const github = coreWithMissingEntry();
    github.comparisons.set('v2.1.4...sha-21x', {
      status: 'ahead',
      aheadBy: 3,
      commits: [
        { sha: 'a', message: 'fix: keep the time empty (#14691)' },
        { sha: 'b', message: 'Merge pull request #14513 from opencrvs/upgrade\n\nfixes #14342' },
        { sha: 'c', message: 'docs: add 2.1.5 to the changelog' },
      ],
      files: ['CHANGELOG.md', 'package.json'],
    });
    const result = await prepareReleasePullRequest(CONFIG, github, input({ entries: [ENTRY_14700] }));
    assert.equal(result.status, 'branch-ready');
    if (result.status !== 'branch-ready') return;
    assert.deepEqual(github.calls, ['commit release-pr/2.1.5 sha-21x docs: add the missing changelog entries of 2.1.5 [CHANGELOG.md]']);
    assert.equal(result.added, 1);
    assert.equal(github.branches.get('release-pr/2.1.5'), result.commit);
    assert.match(changelogSection((await github.fileAt('CHANGELOG.md', result.commit))!, '2.1.5')!, /\[#14700\]/);
    assert.equal(result.next, 'gh pr create --repo opencrvs/opencrvs-core --base release/2.1.x --head release-pr/2.1.5 --title "chore: release 2.1.5" --body-file <file>');
    // The description: the review, the changelog, the changes and the tickets.
    assert.match(result.body, /Release issue: #14804/);
    assert.match(result.body, /The factory added 1 entry/);
    assert.match(result.body, /\/compare\/v2\.1\.4\.\.\.release\/2\.1\.x\): 3 commit\(s\), 2 file\(s\)/);
    assert.match(result.body, /Pull requests in the release: #14513, #14691\./);
    assert.match(result.body, /\| #14700 Fix &#35;13000 search \| Completed \| Completed \| added \|/);
    assert.doesNotMatch(result.body, /more than 60 words/);
    // Nothing in it closes an issue: Factory would attach the pull request to the card of that issue.
    assert.deepEqual(closingReferences(result.body), []);
  });

  test('lists the entries of people that are too long, and does not change them', async () => {
    const github = new FakeReleaseCore();
    github.pulls.clear();
    const long = `- ${LONG_TEXT} [#14690](https://github.com/opencrvs/opencrvs-core/issues/14690)`;
    const changelog = CHANGELOG_215.replace(/^- Time field fills in 01:00\. .*$/m, long);
    github.files.set('sha-21x:CHANGELOG.md', changelog);
    const result = await prepareReleasePullRequest(CONFIG, github, input());
    assert.equal(result.status, 'branch-ready');
    if (result.status !== 'branch-ready') return;
    assert.equal(result.longEntries.length, 1);
    assert.match(result.body, /These entries have more than 60 words[^\n]*\n  - #14690: "Store the signature that an administrator attaches when they create a user\. \.\.\." \(68 words\)/);
    assert.equal(await github.fileAt('CHANGELOG.md', result.commit), changelog);
  });

  test('makes an empty commit when no entry is missing, so that there is always a pull request to review', async () => {
    const github = new FakeReleaseCore();
    github.pulls.clear();
    const result = await prepareReleasePullRequest(CONFIG, github, input());
    assert.equal(result.status, 'branch-ready');
    assert.deepEqual(github.calls, ['commit release-pr/2.1.5 sha-21x chore: release 2.1.5 []']);
    if (result.status === 'branch-ready') assert.match(result.body, /the factory added none\. This pull request has one empty commit/);
  });

  test('changes nothing while a release pull request is open, or when people merged it and the branch did not change after it', async () => {
    const github = coreWithMissingEntry();
    github.pulls.set('release-pr/2.1.5→release/2.1.x', [{ number: 14901, url: 'https://github.com/opencrvs/opencrvs-core/pull/14901', state: 'open', mergeCommit: null }]);
    assert.equal((await prepareReleasePullRequest(CONFIG, github, input({ entries: [ENTRY_14700] }))).status, 'open');
    const merged = new FakeReleaseCore();
    assert.equal((await prepareReleasePullRequest(CONFIG, merged, input())).status, 'reviewed');
    assert.deepEqual([...github.calls, ...merged.calls], []);
  });

  test('makes a new commit when the branch changed after the release pull request merged', async () => {
    const github = new FakeReleaseCore();
    github.branches.set('release/2.1.x', 'sha-new');
    for (const [key, text] of [...github.files]) if (key.startsWith('sha-21x:')) github.files.set(key.replace('sha-21x:', 'sha-new:'), text);
    github.comparisons.set('sha-21x...sha-new', { status: 'ahead', aheadBy: 1, commits: [], files: ['packages/client/src/search.ts'] });
    const result = await prepareReleasePullRequest(CONFIG, github, input());
    assert.equal(result.status, 'branch-ready');
    assert.deepEqual(github.calls, ['commit release-pr/2.1.5 sha-new chore: release 2.1.5 []']);
  });

  test('stops, and commits nothing, when an entry is missing or a ticket is not done', async () => {
    const github = coreWithMissingEntry();
    const missing = await prepareReleasePullRequest(CONFIG, github, input());
    assert.equal(missing.status, 'stopped');
    github.issues.get(92)!.push(doneIssue(14710, { projects: [{ owner: 'opencrvs', number: 14, status: 'In progress' }] }));
    const notDone = await prepareReleasePullRequest(CONFIG, github, input({ entries: [ENTRY_14700] }));
    assert.equal(notDone.status, 'stopped');
    if (notDone.status === 'stopped') assert.match(notDone.problems.join('\n'), /#14710/);
    assert.deepEqual(github.calls, []);
  });
});

describe('mergedPullRequests', () => {
  test('reads the pull requests of squash and merge commits', () => {
    const comparison = {
      status: 'ahead' as const,
      aheadBy: 3,
      files: [],
      commits: [
        { sha: 'a', message: 'fix: one (#2)' },
        { sha: 'b', message: 'Merge pull request #1 from x/y' },
        { sha: 'c', message: 'chore: no number' },
        { sha: 'd', message: 'fix: one again (#2)' },
      ],
    };
    assert.deepEqual(mergedPullRequests(comparison), [1, 2]);
  });
});
