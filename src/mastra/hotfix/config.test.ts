import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkHotfixConfig, checkSecurityConfig, lineBranch, lineProblems, parseHotfixConfig, parseLine, versionLabel, type RepositoryRef } from './config.ts';
import { CONFIG, SECURITY } from './test-support.ts';

const DEFAULT_SECURITY = {
  issues: { owner: 'opencrvs', repo: 'security' },
  embargo: { owner: 'opencrvs', repo: 'opencrvs-embargo' },
  patchRepositories: [
    { owner: 'opencrvs', repo: 'opencrvs-countryconfig' },
    { owner: 'opencrvs', repo: 'opencrvs-farajaland' },
  ],
};

describe('parseHotfixConfig', () => {
  test('is null without FACTORY_HOTFIX_LINES, so the factory has no hotfix board', () => {
    assert.equal(parseHotfixConfig({}), null);
    assert.equal(parseHotfixConfig({ FACTORY_HOTFIX_LINES: ' , ' }), null);
  });

  test('reads the lines in their order and uses the defaults of opencrvs-core, with the security mode on', () => {
    assert.deepEqual(parseHotfixConfig({ FACTORY_HOTFIX_LINES: '2.0.x, 2.1.x' }), { ...CONFIG, security: DEFAULT_SECURITY });
  });

  test('turns the security mode off, and reads its repositories', () => {
    assert.equal(parseHotfixConfig({ FACTORY_HOTFIX_LINES: '2.0.x', FACTORY_HOTFIX_SECURITY: 'off' })?.security, null);
    assert.deepEqual(
      parseHotfixConfig({
        FACTORY_HOTFIX_LINES: '2.0.x',
        FACTORY_HOTFIX_SECURITY_REPOSITORY: 'acme/security',
        FACTORY_HOTFIX_EMBARGO_REPOSITORY: 'acme/core-private',
        FACTORY_HOTFIX_PATCH_REPOSITORIES: '',
      })?.security,
      { issues: { owner: 'acme', repo: 'security' }, embargo: { owner: 'acme', repo: 'core-private' }, patchRepositories: [] },
    );
    assert.throws(() => parseHotfixConfig({ FACTORY_HOTFIX_LINES: '2.0.x', FACTORY_HOTFIX_PATCH_REPOSITORIES: 'countryconfig' }), /FACTORY_HOTFIX_PATCH_REPOSITORIES/);
  });

  test('reads the other variables', () => {
    const config = parseHotfixConfig({
      FACTORY_HOTFIX_LINES: '2.1.x',
      FACTORY_HOTFIX_REPOSITORY: 'acme/core',
      FACTORY_HOTFIX_FINAL_TARGET: 'main',
      FACTORY_HOTFIX_DOCUMENTATION_REPOSITORY: 'acme/docs',
      FACTORY_HOTFIX_SECURITY_LABEL: 'Security',
    });
    assert.deepEqual(config, {
      repository: { owner: 'acme', repo: 'core' },
      supportedLines: ['2.1.x'],
      finalTarget: 'main',
      documentationRepository: { owner: 'acme', repo: 'docs' },
      securityLabel: 'Security',
      security: DEFAULT_SECURITY,
    });
  });

  test('refuses an incorrect repository', () => {
    assert.throws(() => parseHotfixConfig({ FACTORY_HOTFIX_LINES: '2.0.x', FACTORY_HOTFIX_REPOSITORY: 'opencrvs-core' }), /FACTORY_HOTFIX_REPOSITORY/);
  });
});

describe('the lines', () => {
  test('have the form <major>.<minor>.x', () => {
    assert.deepEqual(parseLine('2.10.x'), { major: 2, minor: 10 });
    assert.equal(parseLine('2.0'), null);
    assert.equal(parseLine('2.0.1'), null);
    assert.equal(parseLine('v2.0.x'), null);
    assert.equal(lineBranch('2.0.x'), 'release/2.0.x');
    assert.equal(versionLabel('2.0.x'), 'hotfix:2.0.x');
  });

  test('are correct in version order, oldest first', () => {
    assert.deepEqual(lineProblems(['1.9.x', '2.0.x', '2.1.x', '2.10.x']), []);
  });

  test('are incorrect out of order, two times, in another form, or empty', () => {
    assert.match(lineProblems(['2.1.x', '2.0.x']).join(), /not newer/);
    assert.match(lineProblems(['2.0.x', '2.0.x']).join(), /not newer/);
    assert.match(lineProblems(['2.0.x', '2.1']).join(), /does not have the form/);
    assert.match(lineProblems([]).join(), /no supported line/);
  });
});

describe('checkHotfixConfig', () => {
  test('is correct when every line branch and the final target exist', async () => {
    const branches = new Set(['release/2.0.x', 'release/2.1.x', 'develop']);
    assert.deepEqual(await checkHotfixConfig(CONFIG, async branch => branches.has(branch)), []);
  });

  test('finds a line that has no branch, so that the factory does not start the hotfix board', async () => {
    const config = { ...CONFIG, supportedLines: ['2.0.x', '2.1.x', '2.2.x'] };
    const branches = new Set(['release/2.0.x', 'release/2.1.x', 'develop']);
    assert.deepEqual(await checkHotfixConfig(config, async branch => branches.has(branch)), ['The branch release/2.2.x does not exist in opencrvs/opencrvs-core.']);
  });

  test('gives the error when it cannot read a branch, and does not read branches for incorrect lines', async () => {
    const problems = await checkHotfixConfig(CONFIG, async () => {
      throw new Error('Bad credentials');
    });
    assert.equal(problems.length, 3);
    assert.match(problems[0]!, /Could not read the branch release\/2.0.x: Bad credentials/);
    let reads = 0;
    await checkHotfixConfig({ ...CONFIG, supportedLines: ['2.1.x', '2.0.x'] }, async () => ++reads > 0);
    assert.equal(reads, 0);
  });
});

describe('checkSecurityConfig', () => {
  const name = (repository: RepositoryRef) => `${repository.owner}/${repository.repo}`;

  test('is correct when the factory can read the security repository and the embargo repository has every line branch', async () => {
    const result = await checkSecurityConfig(CONFIG, SECURITY, { branchExists: async () => true, canRead: async () => true });
    assert.deepEqual(result, { problems: [], warnings: [], patchRepositories: SECURITY.patchRepositories });
  });

  test('finds a missing embargo branch and an unreadable security repository, and drops an unreadable patch repository with a warning', async () => {
    const result = await checkSecurityConfig(CONFIG, SECURITY, {
      branchExists: async (repository, branch) => !(name(repository) === 'opencrvs/opencrvs-embargo' && branch === 'release/2.1.x'),
      canRead: async repository => name(repository) === 'opencrvs/opencrvs-embargo',
    });
    assert.deepEqual(result.problems, ['The factory cannot read opencrvs/security. Give the GitHub App access to it.', 'The branch release/2.1.x does not exist in opencrvs/opencrvs-embargo.']);
    assert.deepEqual(result.warnings, ['The factory cannot read opencrvs/opencrvs-countryconfig, so it keeps no patches for it.']);
    assert.deepEqual(result.patchRepositories, []);
  });
});
