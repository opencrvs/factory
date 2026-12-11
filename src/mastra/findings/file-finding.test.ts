import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { createFileFindingTool, DEFAULT_DAILY_LIMIT, fileFinding, type FileFindingResult } from './file-finding.ts';
import { FakeGithub, flakyFinding, MemoryFindingStore } from './test-support.ts';

let time: Date;
let github: FakeGithub;
let store: MemoryFindingStore;

beforeEach(() => {
  time = new Date('2026-12-11T09:00:00Z');
  github = new FakeGithub();
  store = new MemoryFindingStore(() => time);
});

function file(overrides: Parameters<typeof flakyFinding>[0] = {}): Promise<FileFindingResult> {
  return fileFinding({ store, github, now: () => time }, flakyFinding(overrides));
}

/** Files a finding, then sets its issue to `state`, as a person would. */
async function fileAndSet(state: 'open' | 'closed'): Promise<number> {
  const { issueNumber } = await file();
  assert.ok(issueNumber);
  github.issues.get(issueNumber)!.state = state;
  return issueNumber;
}

describe('fileFinding', () => {
  test('files a new issue with the shared body, the labels and the project fields when no issue has the fingerprint', async () => {
    const result = await file();

    assert.equal(result.action, 'created');
    const issue = github.issues.get(result.issueNumber!);
    assert.ok(issue);
    assert.equal(issue.title, 'Flaky E2E test: declaration is sent for approval');
    assert.deepEqual(issue.labels, ['source:flaky-e2e', 'kind:flaky']);
    assert.match(issue.body, /## Summary[\s\S]*## Source[\s\S]*## Evidence[\s\S]*## Reproduction[\s\S]*## Fingerprint/);
    assert.deepEqual(github.projectItems, [
      { issueNodeId: `I_${result.issueNumber}`, textFields: { Source: 'flaky-e2e', Reproduction: flakyFinding().reproduction } },
    ]);
    assert.equal(result.issueUrl, issue.url);
    assert.equal(store.rows.get(flakyFinding().fingerprint)?.issueNumber, result.issueNumber);
  });

  test('comments with the new evidence when an open issue has the fingerprint', async () => {
    const issueNumber = await fileAndSet('open');
    time = new Date('2026-12-12T09:00:00Z');

    const result = await file({ evidence: { text: '6 flaky runs in 7 days.', links: [] } });

    assert.deepEqual([result.action, result.issueNumber], ['commented', issueNumber]);
    assert.equal(github.issues.size, 1);
    assert.equal(github.comments.length, 1);
    assert.equal(github.comments[0]?.issueNumber, issueNumber);
    assert.match(github.comments[0]?.body ?? '', /found it 2 times since 2026-12-11/);
    assert.match(github.comments[0]?.body ?? '', /6 flaky runs in 7 days\./);
    assert.equal(store.rows.get(flakyFinding().fingerprint)?.seenCount, 2);
  });

  test('files a regression issue with a link to the old issue when only a closed issue has the fingerprint', async () => {
    const oldNumber = await fileAndSet('closed');

    const result = await file();

    assert.equal(result.action, 'regression');
    assert.notEqual(result.issueNumber, oldNumber);
    const issue = github.issues.get(result.issueNumber!);
    assert.deepEqual(issue?.labels, ['source:flaky-e2e', 'kind:flaky', 'regression']);
    assert.match(issue?.body ?? '', new RegExp(`The earlier issue, \\[#${oldNumber}\\]\\(https://github.com/opencrvs/opencrvs-core/issues/${oldNumber}\\), is closed`));
    assert.equal(store.rows.get(flakyFinding().fingerprint)?.issueNumber, result.issueNumber);
  });

  test('files a new issue when the issue of the fingerprint was deleted or moved', async () => {
    const { issueNumber } = await file();
    github.issues.delete(issueNumber!);

    const result = await file();

    assert.equal(result.action, 'created');
    assert.doesNotMatch(github.issues.get(result.issueNumber!)?.body ?? '', /came back/);
  });

  describe('dry run', () => {
    test('changes nothing on GitHub and writes what it would do to the table', async () => {
      const first = await file({ dryRun: true });
      const second = await file({ dryRun: true });

      assert.deepEqual([first.action, first.wouldDo, first.issueNumber], ['dry-run', 'created', undefined]);
      assert.match(first.message, /Dry run: the tool would file a new issue\. Nothing changed on GitHub\./);
      assert.equal(second.wouldDo, 'created');
      assert.equal(github.writes, 0);
      assert.deepEqual(
        store.actions.map(({ action, dryRun }) => [action, dryRun]),
        [
          ['created', true],
          ['created', true],
        ],
      );
      assert.equal(store.rows.get(flakyFinding().fingerprint)?.seenCount, 2);
    });

    test('says that it would comment when an open issue has the fingerprint', async () => {
      const issueNumber = await fileAndSet('open');
      const writes = github.writes;

      const result = await file({ dryRun: true });

      assert.deepEqual([result.action, result.wouldDo, result.issueNumber], ['dry-run', 'commented', issueNumber]);
      assert.equal(github.writes, writes);
    });

    test('says that it would file a regression when only a closed issue has the fingerprint', async () => {
      const issueNumber = await fileAndSet('closed');

      const result = await file({ dryRun: true });

      assert.deepEqual([result.wouldDo, result.issueNumber], ['regression', issueNumber]);
      assert.equal(store.rows.get(flakyFinding().fingerprint)?.issueState, 'closed');
    });

    test('is the default when the input does not set dryRun', async () => {
      const tool = createFileFindingTool({ store, github, now: () => time });
      const { dryRun: _dryRun, ...input } = flakyFinding();

      const result = (await tool.execute!(input as never, {} as never)) as FileFindingResult;

      assert.equal(result.action, 'dry-run');
      assert.equal(github.writes, 0);
    });
  });

  describe('daily limit', () => {
    const fingerprint = (index: number) => `test-${index}.spec.ts › flaky ${index}`;

    test(`files at most ${DEFAULT_DAILY_LIMIT} new issues for each source in one UTC day`, async () => {
      for (let index = 0; index < DEFAULT_DAILY_LIMIT; index++) {
        assert.equal((await file({ fingerprint: fingerprint(index) })).action, 'created');
      }

      const limited = await file({ fingerprint: fingerprint(99) });
      const otherSource = await file({ fingerprint: fingerprint(100), source: 'e2e-failures', kind: 'bug' });
      time = new Date('2026-12-12T00:00:00Z');
      const nextDay = await file({ fingerprint: fingerprint(99) });

      assert.equal(limited.action, 'limited');
      assert.match(limited.message, /Not filed, because the source already filed 5 new issues today/);
      assert.equal(otherSource.action, 'created');
      assert.equal(nextDay.action, 'created');
      assert.equal(github.issues.size, DEFAULT_DAILY_LIMIT + 2);
    });

    test('counts a regression as a new issue, and does not count a comment', async () => {
      // 1 created, 1 regression and 1 comment.
      await fileAndSet('closed');
      await fileAndSet('open');
      await file();
      const limitOf = (dailyLimit: number) => fileFinding({ store, github, dailyLimit, now: () => time }, flakyFinding({ fingerprint: fingerprint(2) }));

      const result = await limitOf(2);
      const comment = await fileFinding({ store, github, dailyLimit: 2, now: () => time }, flakyFinding());
      const underLimit = await limitOf(3);

      assert.equal(result.action, 'limited');
      assert.equal(comment.action, 'commented');
      assert.equal(underLimit.action, 'created');
    });

    test('counts dry runs apart from real runs', async () => {
      for (let index = 0; index < DEFAULT_DAILY_LIMIT; index++) await file({ fingerprint: fingerprint(index), dryRun: true });

      const dryRun = await file({ fingerprint: fingerprint(99), dryRun: true });
      const real = await file({ fingerprint: fingerprint(99) });

      assert.equal(dryRun.wouldDo, 'limited');
      assert.equal(real.action, 'created');
    });
  });

  describe('failures', () => {
    test('keeps the issue in the table when the project step fails', async () => {
      github.projectError = new Error('Resource not accessible by integration');

      const result = await file();

      assert.equal(result.action, 'created');
      assert.match(result.message, /Could not add the issue to the project: Resource not accessible by integration/);
      assert.equal(store.rows.get(flakyFinding().fingerprint)?.issueNumber, result.issueNumber);
    });

    test('writes nothing when GitHub does not create the issue', async () => {
      github.createError = new Error('GitHub is down');

      await assert.rejects(file(), /GitHub is down/);

      assert.equal(store.rows.size, 0);
      assert.equal(store.actions.length, 0);
    });
  });

  test('two calls at the same time for one fingerprint file one issue and one comment', async () => {
    github.createDelayMs = 20;

    const results = await Promise.all([file(), file()]);

    assert.deepEqual(results.map(({ action }) => action).sort(), ['commented', 'created']);
    assert.equal(github.issues.size, 1);
  });
});
