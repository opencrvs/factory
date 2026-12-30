import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { factsTool } from './tools.ts';
import { logExcerpt, type RenovateFacts } from './facts.ts';
import { toCheck } from './github.ts';
import { readLockfile } from './lockfile.ts';
import { readPackument } from './npm.ts';
import { findAdvisoryIds, findUpdates } from './pull-request-body.ts';
import { BASE_COMMIT, BODY, CARD, fakeOptions, LOCKFILE } from './test-support.ts';

async function factsOf(options: ReturnType<typeof fakeOptions>['options']): Promise<RenovateFacts> {
  const result = await factsTool(options, CARD);
  assert.ok(result.status === 'ok');
  return result.facts;
}

describe('the body of a Renovate pull request', () => {
  test('gives the update and the parent of a scoped override', () => {
    assert.deepEqual(findUpdates(BODY), [{ renovateName: 'serve-handler>minimatch', package: 'minimatch', onlyUnder: 'serve-handler', from: '3.1.5', to: '11.0.8' }]);
  });

  test('gives a scoped package with a plain name one time', () => {
    const row = '| `@fastify/static` | [`8.0.0` → `9.0.0`](https://renovatebot.com/diffs/npm/@fastify%2fstatic/8.0.0/9.0.0) |\n';
    assert.deepEqual(findUpdates(row + row), [{ renovateName: '@fastify/static', package: '@fastify/static', onlyUnder: null, from: '8.0.0', to: '9.0.0' }]);
  });

  test('gives only the advisories under the alert headings', () => {
    assert.deepEqual(findAdvisoryIds(BODY), ['GHSA-c859-jr93-m5j4']);
  });
});

describe('the lockfile', () => {
  test('gives each installed version with its workspace packages, also through an alias', () => {
    const usage = readLockfile(LOCKFILE, 'pnpm-lock.yaml')('minimatch');
    assert.deepEqual(usage.installedVersions, [
      { version: '2.0.0', workspacePackages: [{ importer: '.', kinds: ['devDependencies'] }], exampleChains: ['. [devDependencies] > serve@14.2.0 > serve-handler@6.1.6 > minimatch@2.0.0'] },
      { version: '3.1.5', workspacePackages: [{ importer: '.', kinds: ['devDependencies'] }], exampleChains: ['. [devDependencies] > serve@14.2.0 > serve-handler@6.1.6 > minimatch@3.1.5'] },
      { version: '9.0.9', workspacePackages: [{ importer: 'packages/events', kinds: ['dependencies'] }], exampleChains: ['packages/events [dependencies] > minimatch@9.0.9'] },
    ]);
    assert.deepEqual(usage.directDependents, [{ importer: 'packages/events', kind: 'dependencies', specifier: '^9.0.0', version: '9.0.9' }]);
    assert.deepEqual(Object.keys(usage.overrides), ['serve-handler>minimatch', 'minimatch@>=9 <10']);
  });

  test('gives paths from the root of the repository', () => {
    const usage = readLockfile(LOCKFILE, 'packages/countryconfig-template/pnpm-lock.yaml')('serve');
    assert.deepEqual(usage.directDependents.map(dependent => dependent.importer), ['packages/countryconfig-template']);
  });
});

describe('the facts', () => {
  test('read the lockfiles at the head of the base branch', async () => {
    const { github, options } = fakeOptions();
    const facts = await factsOf(options);
    assert.equal(facts.baseSha, BASE_COMMIT);
    assert.ok(github.reads.includes(`pnpm-lock.yaml@${BASE_COMMIT}`));
    assert.equal(facts.packages[0]?.usage.length, 2);
  });

  test('leave the lockfiles out of the diff, and shorten a long advisory', async () => {
    const facts = await factsOf(fakeOptions().options);
    assert.match(facts.manifestDiff, /package\.json/);
    assert.doesNotMatch(facts.manifestDiff, /pnpm-lock/);
    assert.deepEqual(facts.pr.changedFiles, ['package.json', 'pnpm-lock.yaml']);
    const [advisory] = facts.advisories;
    assert.match(advisory && 'description' in advisory ? (advisory.description ?? '') : '', /\[truncated 1000 characters\]$/);
  });

  test('keep a failed lookup as an error', async () => {
    const { github, options } = fakeOptions();
    github.lookupError = new Error('rate limit');
    const facts = await factsOf(options);
    assert.deepEqual(facts.advisories, [{ id: 'GHSA-c859-jr93-m5j4', error: 'rate limit' }]);
    assert.deepEqual(facts.packages[0]?.usage[0], { lockfile: 'pnpm-lock.yaml', error: 'rate limit' });
  });

  test('give the pending and the failed checks, without the prescreen workflow', async () => {
    const { github, options } = fakeOptions();
    const check = { workflow: 'CI', done: true, failed: true, url: null };
    github.logs.set(7, 'Z line\n##[error]Tests failed');
    github.checkList = [
      { ...check, name: 'lint', failed: false },
      { ...check, name: 'e2e', done: false, failed: false },
      { ...check, name: 'prescreen', workflow: 'Renovate security prescreen' },
      { ...check, name: 'test 1', url: 'https://github.com/opencrvs/opencrvs-core/actions/runs/1/job/7' },
      { ...check, name: 'test 2', url: 'https://github.com/opencrvs/opencrvs-core/actions/runs/1/job/8' },
      ...[3, 4, 5, 6, 7].map(number => ({ ...check, name: `test ${number}` })),
    ];
    const { checks } = await factsOf(options);
    assert.equal(checks.total, 9);
    assert.deepEqual(checks.pending, ['CI / e2e']);
    assert.match(checks.failed[0]?.logExcerpt ?? '', /##\[error\]Tests failed/);
    assert.equal(checks.failed[1]?.logExcerpt, 'The log could not be read: Gone');
    assert.equal(checks.failed.length, 6);
    assert.deepEqual(checks.failedNotShown, ['CI / test 7']);
  });
});

test('logExcerpt keeps the lines before the error, without times and colors', () => {
  const lines = Array.from({ length: 100 }, (_, index) => `2026-12-02T12:51:26.1Z \u001b[31mline ${index}\u001b[0m`);
  const excerpt = logExcerpt([...lines, '2026-12-02T12:51:26.1Z ##[error]Failed', 'after 1', 'after 2', 'after 3'].join('\n'));
  assert.match(excerpt, /^line 63\n/);
  assert.match(excerpt, /line 99\n##\[error\]Failed\nafter 1\nafter 2$/);
});

test('toCheck reads check runs and commit statuses', () => {
  const run = { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'TIMED_OUT', detailsUrl: 'u', checkSuite: { workflowRun: { workflow: { name: 'CI' } } } } as const;
  assert.deepEqual(toCheck(run), { name: 'build', workflow: 'CI', done: true, failed: true, url: 'u' });
  assert.equal(toCheck({ ...run, conclusion: 'SKIPPED' }).failed, false);
  assert.equal(toCheck({ ...run, status: 'IN_PROGRESS', conclusion: null }).done, false);
  assert.deepEqual(toCheck({ __typename: 'StatusContext', context: 'x', state: 'PENDING', targetUrl: null }), { name: 'x', workflow: null, done: false, failed: false, url: null });
});

test('readPackument gives the age, the last publish and the source repository', () => {
  const facts = readPackument(
    {
      'dist-tags': { latest: '2.0.0' },
      time: { created: '2020-01-01T00:00:00Z', modified: '2026-12-29T00:00:00Z', '2.0.0': '2026-12-20T00:00:00Z', '1.0.0': '2020-01-01T00:00:00Z' },
      versions: { '1.0.0': { deprecated: 'old' } },
      repository: { url: 'git+https://github.com/isaacs/minimatch.git' },
    },
    ['1.0.0', '2.0.0', '3.0.0'],
    Date.parse('2026-12-30T00:00:00Z'),
  );
  assert.deepEqual(facts.targets.map(target => [target.ageInDays, target.deprecated]), [[2555, 'old'], [10, null], [null, null]]);
  assert.equal(facts.lastPublishAt, '2026-12-20T00:00:00Z');
  assert.equal(facts.repository, 'isaacs/minimatch');
});
