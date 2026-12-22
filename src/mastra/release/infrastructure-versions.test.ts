import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { describeMismatches, indentedField, infrastructureVersionMismatches, inputDefaults, sha256, shellVariable } from './infrastructure-versions.ts';
import { infrastructureVersionFiles } from './test-support.ts';

/** A reader of the files of a fake at a commit. */
function reader(files: Array<[string, string]>, sha: string) {
  const map = new Map(files);
  return async (path: string) => map.get(`${sha}:${path}`) ?? null;
}

describe('the version fields of infrastructure', () => {
  test('reads the env and the input defaults of a workflow, and skips an input with no default', () => {
    const [, deploy] = infrastructureVersionFiles('x', '2.1.5')[1]!;
    assert.equal(indentedField(deploy, 'OPENCRVS_CHART_VERSION'), 'v2.1.5');
    // workflow_call declares the inputs with no default, and `with:` passes them on: only workflow_dispatch has defaults.
    assert.deepEqual(inputDefaults(deploy, 'core-image-tag'), ['v2.1.5']);
    assert.deepEqual(inputDefaults(deploy, 'countryconfig-image-tag'), ['v2.1.5']);
    assert.deepEqual(inputDefaults(deploy, 'missing'), []);
  });

  test('reads a shell variable', () => {
    assert.equal(shellVariable('set -e\nINFRASTRUCTURE_VERSION="v2.2.0"\nX=1', 'INFRASTRUCTURE_VERSION'), 'v2.2.0');
    assert.equal(shellVariable('INFRASTRUCTURE_VERSION_X=1', 'INFRASTRUCTURE_VERSION'), null);
  });
});

describe('infrastructureVersionMismatches', () => {
  test('finds nothing when init-release.yml of infrastructure set every file', async () => {
    assert.deepEqual(await infrastructureVersionMismatches(reader(infrastructureVersionFiles('sha', '2.1.5'), 'sha'), { version: '2.1.5' }), []);
  });

  test('finds the chart versions and the image defaults of the previous release', async () => {
    const mismatches = await infrastructureVersionMismatches(reader(infrastructureVersionFiles('sha', '2.1.4'), 'sha'), { version: '2.1.5' });
    assert.deepEqual(
      mismatches.map(entry => `${entry.file} ${entry.field} ${entry.found}`),
      [
        '.github/workflows/deploy-opencrvs.yml OPENCRVS_CHART_VERSION v2.1.4',
        '.github/workflows/deploy-opencrvs.yml core-image-tag default v2.1.4',
        '.github/workflows/deploy-opencrvs.yml countryconfig-image-tag default v2.1.4',
        '.github/workflows/deploy-dependencies.yml DEPENDENCIES_CHART_VERSION v2.1.4',
      ],
    );
    assert.match(describeMismatches(mismatches), /^\.github\/workflows\/deploy-opencrvs\.yml OPENCRVS_CHART_VERSION is v2\.1\.4, not v2\.1\.5; /);
  });

  test('skips a field that the line does not have: release/2.0.x has no OPENCRVS_CHART_VERSION', async () => {
    const files = infrastructureVersionFiles('sha', '2.0.9').map(([key, text]): [string, string] => [key, text.replace(/^\s*OPENCRVS_CHART_VERSION:.*\n/m, '')]);
    assert.deepEqual(await infrastructureVersionMismatches(reader(files, 'sha'), { version: '2.0.9' }), []);
    assert.deepEqual(await infrastructureVersionMismatches(reader([], 'sha'), { version: '2.0.9' }), []);
  });

  test('checks the pins of the bootstrap script: its version and the SHA-256 sums of its helpers', async () => {
    const helper = '#!/bin/bash\necho node runner\n';
    const files: Array<[string, string]> = [
      ...infrastructureVersionFiles('sha', '2.2.0'),
      ['sha:scripts/bootstrap/opencrvs-bootstrap.sh', `INFRASTRUCTURE_VERSION="v2.2.0"\nCREATE_PROVISION_USER_SHA256="${sha256('user')}"\nNODE_RUNNER_SHA256="0000"\n`],
      ['sha:scripts/bootstrap/create-provision-user.sh', 'user'],
      ['sha:scripts/bootstrap/node-runner.sh', helper],
    ];
    const mismatches = await infrastructureVersionMismatches(reader(files, 'sha'), { version: '2.2.0' });
    assert.deepEqual(mismatches, [{ file: 'scripts/bootstrap/opencrvs-bootstrap.sh', field: 'NODE_RUNNER_SHA256', found: '0000', expected: sha256(helper) }]);
  });

  test('skips the bootstrap script of an older line, which has no pins', async () => {
    const files: Array<[string, string]> = [...infrastructureVersionFiles('sha', '2.1.6'), ['sha:scripts/bootstrap/opencrvs-bootstrap.sh', 'PROVISION_USER="provision"\nMIN_UBUNTU_VERSION="24.04"\n']];
    assert.deepEqual(await infrastructureVersionMismatches(reader(files, 'sha'), { version: '2.1.6' }), []);
  });
});
