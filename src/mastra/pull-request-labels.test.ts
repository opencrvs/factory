import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { PullRequestLabelsIntegration, type LabelsGithub, type PullRequestRef } from './pull-request-labels.ts';

const LABEL = '🔒 Keep e2e';
const URL = 'https://github.com/opencrvs/opencrvs-core/pull/14735';

function fakeGithub(fail?: Error): LabelsGithub & { calls: Array<{ ref: PullRequestRef; labels: string[] }> } {
  const calls: Array<{ ref: PullRequestRef; labels: string[] }> = [];
  return {
    calls,
    async addLabels(ref, labels) {
      calls.push({ ref, labels });
      if (fail) throw fail;
    },
  };
}

async function observe(integration: PullRequestLabelsIntegration, toolContext: { toolName: string; input: unknown; output?: unknown; error?: unknown }) {
  await integration.postToolObserver({ toolContext: { context: {}, ...toolContext } });
}

describe('PullRequestLabelsIntegration', () => {
  test('labels a pull request that the agent opens with the Factory tool', async () => {
    const github = fakeGithub();
    const integration = new PullRequestLabelsIntegration({ labels: [LABEL], github });
    await observe(integration, { toolName: 'source_control_create_change_request', input: { title: 'fix' }, output: { id: '14735', url: URL } });
    assert.deepEqual(github.calls, [{ ref: { owner: 'opencrvs', repo: 'opencrvs-core', number: 14735 }, labels: [LABEL] }]);
  });

  test('labels a pull request that the agent opens with gh pr create', async () => {
    const github = fakeGithub();
    const integration = new PullRequestLabelsIntegration({ labels: [LABEL], github });
    await observe(integration, {
      toolName: 'execute_command',
      input: { command: 'gh pr create --base develop --title "fix: a bug" --body-file /tmp/body.md' },
      output: { stdout: `Creating pull request for factory/issue-1 into develop in opencrvs/opencrvs-core\n\n${URL}\n` },
    });
    assert.deepEqual(github.calls, [{ ref: { owner: 'opencrvs', repo: 'opencrvs-core', number: 14735 }, labels: [LABEL] }]);
  });

  test('does nothing for other tools and commands', async () => {
    const github = fakeGithub();
    const integration = new PullRequestLabelsIntegration({ labels: [LABEL], github });
    await observe(integration, { toolName: 'execute_command', input: { command: 'gh pr view 14735' }, output: { stdout: URL } });
    await observe(integration, { toolName: 'source_control_get_change_request', input: { changeRequestId: '14735' }, output: { url: URL } });
    await observe(integration, { toolName: 'execute_command', input: { command: 'gh pr create --dry-run' }, output: { stdout: 'Would have created a pull request' } });
    assert.deepEqual(github.calls, []);
  });

  test('does nothing when the tool failed', async () => {
    const github = fakeGithub();
    const integration = new PullRequestLabelsIntegration({ labels: [LABEL], github });
    await observe(integration, { toolName: 'source_control_create_change_request', input: {}, output: { url: URL }, error: new Error('Self-review has not approved this branch.') });
    assert.deepEqual(github.calls, []);
  });

  test('does not throw when GitHub refuses the labels', async () => {
    const github = fakeGithub(new Error('Resource not accessible by integration'));
    const integration = new PullRequestLabelsIntegration({ labels: [LABEL], github });
    await observe(integration, { toolName: 'source_control_create_change_request', input: {}, output: { url: URL } });
    assert.equal(github.calls.length, 1);
  });

  test('does nothing without labels', async () => {
    const github = fakeGithub();
    const integration = new PullRequestLabelsIntegration({ labels: [' ', ''], github });
    await observe(integration, { toolName: 'source_control_create_change_request', input: {}, output: { url: URL } });
    assert.deepEqual(github.calls, []);
    assert.deepEqual(integration.diagnostics(), { configured: true, labels: [] });
  });
});
