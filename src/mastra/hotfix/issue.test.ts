import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkIssue, forwardBranch, isSecurityIssue, originalBranch, rejectionComment, REJECTED_MARKER, targetsOf, versionsInLabels } from './issue.ts';
import { CONFIG } from './test-support.ts';

describe('the branches of a hotfix', () => {
  test('have the names of the spec', () => {
    assert.equal(originalBranch(14194, '2.0.x'), 'hotfix/14194-20x');
    assert.equal(forwardBranch(14194, '2.1.x'), 'hotfix/14194-into-21x');
    assert.equal(forwardBranch(14194, 'develop'), 'hotfix/14194-into-develop');
  });

  test('go from the line of the issue to each newer line and to develop', () => {
    assert.deepEqual(targetsOf(CONFIG, 14194, '2.0.x'), {
      original: { target: '2.0.x', base: 'release/2.0.x', head: 'hotfix/14194-20x' },
      forward: [
        { target: '2.1.x', base: 'release/2.1.x', head: 'hotfix/14194-into-21x' },
        { target: 'develop', base: 'develop', head: 'hotfix/14194-into-develop' },
      ],
    });
    assert.deepEqual(
      targetsOf(CONFIG, 7, '2.1.x').forward.map(target => target.base),
      ['develop'],
    );
    assert.throws(() => targetsOf(CONFIG, 7, '1.9.x'), /not a supported line/);
  });
});

describe('checkIssue', () => {
  test('takes an issue with one version label of a supported line', () => {
    const check = checkIssue(CONFIG, { number: 14194, labels: ['bug', 'hotfix:2.0.x'] });
    assert.ok(check.ok);
    assert.equal(check.line, '2.0.x');
    assert.equal(check.security, false);
    assert.equal(check.original.base, 'release/2.0.x');
    assert.deepEqual(
      check.forward.map(target => target.target),
      ['2.1.x', 'develop'],
    );
  });

  test('rejects an issue whose version is not in the supported lines, and tells why', () => {
    const check = checkIssue(CONFIG, { number: 1, labels: ['hotfix:1.9.x'] });
    assert.ok(!check.ok);
    assert.equal(check.code, 'unsupported-version');
    assert.equal(check.reason, 'The version 1.9.x is not a supported line. The supported lines are: hotfix:2.0.x, hotfix:2.1.x.');
  });

  test('rejects an issue with no version, and an issue with more than one version', () => {
    const none = checkIssue(CONFIG, { number: 1, labels: ['bug'] });
    assert.ok(!none.ok);
    assert.equal(none.code, 'no-version');
    const many = checkIssue(CONFIG, { number: 1, labels: ['hotfix:2.0.x', 'Hotfix:2.1.x'] });
    assert.ok(!many.ok);
    assert.equal(many.code, 'many-versions');
    assert.match(many.reason, /hotfix:2.0.x, hotfix:2.1.x/);
  });

  test('counts one label one time, and reads labels without case', () => {
    assert.deepEqual(versionsInLabels(['HOTFIX:2.0.x', 'hotfix:2.0.x', 'hotfixes', 'other']), ['2.0.x']);
  });

  test('finds a security issue by its label, without case, or by a link to an advisory', () => {
    assert.equal(isSecurityIssue(CONFIG, { labels: ['Security'] }), true);
    assert.equal(isSecurityIssue(CONFIG, { labels: [], body: 'See GHSA-2c4m-59x9-fr2g.' }), true);
    assert.equal(isSecurityIssue(CONFIG, { labels: ['bug'], body: 'A bug.' }), false);
    const check = checkIssue(CONFIG, { number: 2, labels: ['hotfix:2.1.x', 'security'] });
    assert.ok(check.ok && check.security);
  });

  test('gives a rejection comment with the reason and the marker', () => {
    const check = checkIssue(CONFIG, { number: 1, labels: [] });
    assert.ok(!check.ok);
    const comment = rejectionComment(check);
    assert.ok(comment.startsWith(REJECTED_MARKER));
    assert.ok(comment.includes(check.reason));
  });
});
