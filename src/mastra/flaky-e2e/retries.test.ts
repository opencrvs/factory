import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { countsAsFlaky, fingerprintOf, normalizeTestFile, parseRetries, testName } from './retries.ts';
import { fixture, makeZip } from './test-support.ts';
import { readZip } from './zip.ts';

describe('parseRetries', () => {
  test('reads schema version 1 from a pull request run of opencrvs-core', () => {
    const parsed = parseRetries(fixture('retries-v1-pull-request.json').toString('utf8'));

    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.invalid, 0);
    assert.deepEqual(
      parsed.tests.map(({ file, title, outcome, retryCostMs }) => ({ file, title, outcome, retryCostMs })),
      [
        {
          file: 'packages/testland/e2e/testcases/offline/offline-declaration-with-document.spec.ts',
          title: 'Birth declaration made offline with a supporting document syncs after reconnecting',
          outcome: 'flaky',
          retryCostMs: 42990,
        },
      ],
    );
    assert.deepEqual(parsed.tests[0]!.attempts[0], { status: 'failed', durationMs: 42990, error: 'Error: expect(received).toBe(expected) // Object.is equality' });
  });

  test('reads schema version 1 from a develop run, with a test that failed every attempt', () => {
    const parsed = parseRetries(fixture('retries-v1-develop.json').toString('utf8'));

    assert.deepEqual(
      parsed.tests.map(({ title, outcome, attempts }) => `${outcome} ${attempts.length} ${title}`),
      ['unexpected 4 Certified copies', 'flaky 2 Certified copies renders spouse age correctly'],
    );
  });

  test('reads schema version 0, the bare array that the release lines write', () => {
    const parsed = parseRetries(fixture('retries-v0.json').toString('utf8'));

    assert.equal(parsed.schemaVersion, 0);
    assert.equal(parsed.tests.length, 1);
    assert.equal(parsed.tests[0]!.attempts.length, 3);
    assert.equal(parsed.tests[0]!.file, 'packages/testland/e2e/testcases/print-certificate/birth/certified-copy-signatures.spec.ts');
  });

  test('refuses another schema version, and counts the records without the fields of a test', () => {
    assert.throws(() => parseRetries('{"schemaVersion":2,"tests":[]}'), /cannot read \(schemaVersion: 2\)/);
    assert.throws(() => parseRetries('"text"'), /cannot read/);

    const parsed = parseRetries(JSON.stringify([{ file: 'a.spec.ts' }, { file: 'b.spec.ts', title: 'b', outcome: 'flaky', attempts: [{ status: 'failed', durationMs: 1 }] }]));
    assert.equal(parsed.invalid, 1);
    assert.equal(parsed.tests[0]!.attempts[0]!.error, '');
  });
});

describe('the fingerprint', () => {
  test('is the test file and the title, without the line, in the form of the issues that the factory filed', () => {
    assert.equal(
      fingerprintOf('packages/testland/e2e/testcases/form-state/form-state.spec.ts', 'Form state › Action annotation state is not persisted to another action instance'),
      'packages/testland/e2e/testcases/form-state/form-state.spec.ts › Form state › Action annotation state is not persisted to another action instance',
    );
  });

  test('is the same for a longer path from another machine', () => {
    assert.equal(normalizeTestFile('/home/runner/work/opencrvs-core/opencrvs-core/packages/testland/e2e/a.spec.ts'), 'packages/testland/e2e/a.spec.ts');
    assert.equal(fingerprintOf('C:\\work\\packages\\testland\\e2e\\a.spec.ts', 'A'), fingerprintOf('packages/testland/e2e/a.spec.ts', 'A'));
  });

  test('stays within the 500 characters of fileFinding, and different for two long titles', () => {
    const first = fingerprintOf('packages/testland/e2e/a.spec.ts', `${'x'.repeat(600)} one`);
    const second = fingerprintOf('packages/testland/e2e/a.spec.ts', `${'x'.repeat(600)} two`);

    assert.ok(first.length <= 500, `${first.length}`);
    assert.notEqual(first, second);
  });

  test('testName is the title of the test without its describe blocks', () => {
    assert.equal(testName('POST /api/events/events/{eventId}/notify › Registrar can reject an event notified via integration'), 'Registrar can reject an event notified via integration');
    assert.equal(testName('A test'), 'A test');
  });
});

describe('countsAsFlaky', () => {
  test('counts a flaky result everywhere, and a test that failed every attempt only on develop', () => {
    assert.equal(countsAsFlaky({ outcome: 'flaky', mainline: false }), true);
    assert.equal(countsAsFlaky({ outcome: 'unexpected', mainline: false }), false);
    assert.equal(countsAsFlaky({ outcome: 'flaky', mainline: true }), true);
    assert.equal(countsAsFlaky({ outcome: 'unexpected', mainline: true }), true);
    assert.equal(countsAsFlaky({ outcome: 'expected', mainline: true }), false);
  });
});

describe('readZip', () => {
  test('reads retries.json from a real artifact of opencrvs-core, which GitHub compresses with deflate', () => {
    const files = readZip(fixture('retries-shard-11-attempt-1.zip'));

    assert.deepEqual([...files.keys()], ['retries.json']);
    assert.deepEqual(JSON.parse(files.get('retries.json')!.toString('utf8')), JSON.parse(fixture('retries-v1-pull-request.json').toString('utf8')));
  });

  test('reads a stored file, and refuses data that is not a zip archive', () => {
    assert.equal(readZip(makeZip({ 'a.txt': 'hello', 'b/c.json': '{}' })).get('b/c.json')?.toString(), '{}');
    assert.throws(() => readZip(new TextEncoder().encode('not a zip archive, but long enough to search')), /not a zip archive/);
  });
});
