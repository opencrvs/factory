import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { CLAUDE_REVIEW_COMMENT, CLAUDE_REVIEW_WORKFLOW, ClaudeReviewRequestIntegration, type ClaudeReviewGithub, type ReviewedPullRequest } from './claude-review-request.ts';
import type { PullRequestRef } from './pull-request-labels.ts';

const URL = 'https://github.com/opencrvs/opencrvs-embargo/pull/74';
const REF = { owner: 'opencrvs', repo: 'opencrvs-embargo', number: 74 };

function fakeGithub(pull: ReviewedPullRequest, workflowOn: string[], fail?: Error): ClaudeReviewGithub & { comments: Array<{ ref: PullRequestRef; body: string }>; reads: string[] } {
  const comments: Array<{ ref: PullRequestRef; body: string }> = [];
  const reads: string[] = [];
  return {
    comments,
    reads,
    async pullRequest() {
      if (fail) throw fail;
      return pull;
    },
    async hasFile(_ref, path, branch) {
      reads.push(branch);
      return path === CLAUDE_REVIEW_WORKFLOW && workflowOn.includes(branch);
    },
    async comment(ref, body) {
      comments.push({ ref, body });
    },
  };
}

async function opened(integration: ClaudeReviewRequestIntegration, url = URL) {
  await integration.postToolObserver({
    toolContext: {
      context: {},
      toolName: 'execute_command',
      input: { command: 'gh pr create --repo opencrvs/opencrvs-embargo --base release/2.0.x --head hotfix/36-20x --title "fix" --body-file /tmp/body.md' },
      output: { stdout: `${url}\n` },
    },
  });
}

describe('ClaudeReviewRequestIntegration', () => {
  test('asks for a Claude review of a pull request into a branch without the workflow', async () => {
    const github = fakeGithub({ base: 'release/2.0.x', head: 'hotfix/36-20x', defaultBranch: 'develop' }, ['develop']);
    await opened(new ClaudeReviewRequestIntegration({ github }));
    assert.deepEqual(github.comments, [{ ref: REF, body: CLAUDE_REVIEW_COMMENT }]);
  });

  test('does nothing for a pull request into the default branch: the pull_request event starts the review', async () => {
    const github = fakeGithub({ base: 'develop', head: 'hotfix/36-into-develop', defaultBranch: 'develop' }, ['develop']);
    await opened(new ClaudeReviewRequestIntegration({ github }));
    assert.deepEqual(github.comments, []);
    assert.deepEqual(github.reads, []);
  });

  test('does nothing when the base branch has the workflow', async () => {
    const github = fakeGithub({ base: 'release/2.2.x', head: 'hotfix/36-22x', defaultBranch: 'develop' }, ['develop', 'release/2.2.x']);
    await opened(new ClaudeReviewRequestIntegration({ github }));
    assert.deepEqual(github.comments, []);
  });

  test('does nothing in a repository without Claude review', async () => {
    const github = fakeGithub({ base: 'release-v2.0.x', head: 'fix', defaultBranch: 'develop' }, []);
    await opened(new ClaudeReviewRequestIntegration({ github }), 'https://github.com/opencrvs/opencrvs-farajaland/pull/3');
    assert.deepEqual(github.comments, []);
  });

  test('does nothing for a public pull request of a security card: its review is public', async () => {
    const github = fakeGithub({ base: 'release/2.0.x', head: 'security/36-20x', defaultBranch: 'develop' }, ['develop']);
    await opened(new ClaudeReviewRequestIntegration({ github }), 'https://github.com/opencrvs/opencrvs-core/pull/14900');
    assert.deepEqual(github.comments, []);
  });

  test('does nothing for other commands', async () => {
    const github = fakeGithub({ base: 'release/2.0.x', head: 'hotfix/36-20x', defaultBranch: 'develop' }, ['develop']);
    const integration = new ClaudeReviewRequestIntegration({ github });
    await integration.postToolObserver({ toolContext: { context: {}, toolName: 'execute_command', input: { command: 'gh pr view 74' }, output: { stdout: URL } } });
    assert.deepEqual(github.comments, []);
  });

  test('does not throw when GitHub cannot be read', async () => {
    const github = fakeGithub({ base: 'release/2.0.x', head: 'hotfix/36-20x', defaultBranch: 'develop' }, ['develop'], new Error('Not Found'));
    await opened(new ClaudeReviewRequestIntegration({ github }));
    assert.deepEqual(github.comments, []);
  });
});
