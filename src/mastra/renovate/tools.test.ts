import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { renovateBoard } from '../boards/renovate.ts';
import { VERDICTS } from './store.ts';
import { CARD, COMMIT_A, COMMIT_B, fakeOptions } from './test-support.ts';
import { createRenovateTools, factsTool, pullRequestOf, verdictTool } from './tools.ts';

const INPUT = { verdict: 'merge-now', reason: 'We call minimatch.escape() with input from users.' } as const;

describe('the card of the Renovate tools', () => {
  test('must be an opencrvs-core pull request in Prescreen', () => {
    const { options } = fakeOptions();
    assert.equal(pullRequestOf(CARD, options), 14580);
    assert.match(pullRequestOf(null, options) as string, /Only the session of a card on the Renovate board/);
    assert.match(pullRequestOf({ ...CARD, board: 'work' }, options) as string, /Only the session of a card on the Renovate board/);
    assert.match(pullRequestOf({ ...CARD, stage: 'merge-now' }, options) as string, /works only in prescreen/);
    assert.match(pullRequestOf({ ...CARD, pullRequestUrl: null }, options) as string, /not a pull request of opencrvs\/opencrvs-core/);
    assert.match(pullRequestOf({ ...CARD, pullRequestUrl: 'https://github.com/opencrvs/infrastructure/pull/5' }, options) as string, /not a pull request of/);
  });
});

describe('renovate_facts', () => {
  test('returns the facts and records the commit', async () => {
    const { github, store, options } = fakeOptions();
    const result = await factsTool(options, CARD);
    assert.equal(result.status, 'ok');
    assert.equal(result.status === 'ok' && result.facts.headSha, COMMIT_A);
    assert.equal((await store.find(14580))?.headSha, COMMIT_A);
    assert.ok(github.reads.includes(`checks ${COMMIT_A}`));
  });

  test('refuses when a commit lands during the lookups, and records nothing', async () => {
    const { github, store, options } = fakeOptions();
    github.onChangedFiles = () => (github.pull.headSha = COMMIT_B);
    const result = await factsTool(options, CARD);
    assert.match(result.status === 'refused' ? result.message : '', /has a new commit/);
    assert.equal(store.rows.size, 0);
  });

  test('refuses a pull request that is closed, not from Renovate or not a security update', async () => {
    for (const [change, message] of [
      [{ state: 'closed' }, /is not open/],
      [{ author: 'someone' }, /is not renovate\[bot\]/],
      [{ labels: [] }, /does not have the label "Security"/],
    ] as const) {
      const { github, store, options } = fakeOptions();
      Object.assign(github.pull, change);
      const result = await factsTool(options, CARD);
      assert.match(result.status === 'refused' ? result.message : '', message);
      assert.equal(store.rows.size, 0);
    }
  });

  test('removes the earlier verdict', async () => {
    const { store, options } = fakeOptions();
    await factsTool(options, CARD);
    await verdictTool(options, CARD, INPUT);
    await factsTool(options, CARD);
    assert.equal((await store.find(14580))?.verdict, null);
  });
});

describe('renovate_verdict', () => {
  test('saves the verdict with the commit of the facts', async () => {
    const { store, options } = fakeOptions();
    await factsTool(options, CARD);
    const result = await verdictTool(options, CARD, INPUT);
    assert.deepEqual(result, { status: 'saved', verdict: 'merge-now', headSha: COMMIT_A, next: 'Call factory_report_outcome with the outcome "merge-now".' });
    const saved = await store.find(14580);
    assert.deepEqual({ ...saved, verdictAt: null }, { headSha: COMMIT_A, ...INPUT, verdictAt: null, mergeAskedAt: null });
  });

  test('refuses when there are no facts', async () => {
    const { options } = fakeOptions();
    const result = await verdictTool(options, CARD, INPUT);
    assert.match(result.status === 'refused' ? result.message : '', /Call renovate_facts first/);
  });

  test('refuses when a commit landed after the facts', async () => {
    const { github, store, options } = fakeOptions();
    await factsTool(options, CARD);
    github.pull.headSha = COMMIT_B;
    const result = await verdictTool(options, CARD, INPUT);
    assert.match(result.status === 'refused' ? result.message : '', /has a new commit/);
    assert.equal((await store.find(14580))?.verdict, null);
  });

  test('refuses from another phase and for a closed pull request', async () => {
    const { github, store, options } = fakeOptions();
    await factsTool(options, CARD);
    assert.equal((await verdictTool(options, { ...CARD, stage: 'merge-now' }, INPUT)).status, 'refused');
    github.pull.state = 'closed';
    assert.equal((await verdictTool(options, CARD, INPUT)).status, 'refused');
    assert.equal((await store.find(14580))?.verdict, null);
  });
});

describe('the Renovate tools', () => {
  test('take only the judgement from the agent', () => {
    const tools = createRenovateTools(fakeOptions().options);
    const schemaOf = (tool: { inputSchema?: unknown }) => tool.inputSchema as { shape: object; safeParse: (input: unknown) => { success: boolean } };
    assert.deepEqual(Object.keys(schemaOf(tools.renovate_facts).shape), []);
    const verdict = schemaOf(tools.renovate_verdict);
    assert.deepEqual(Object.keys(verdict.shape), ['verdict', 'reason']);
    assert.ok(verdict.safeParse(INPUT).success);
    for (const input of [{ ...INPUT, verdict: 'merge' }, { ...INPUT, reason: '  ' }, { ...INPUT, reason: 'x'.repeat(1001) }]) assert.ok(!verdict.safeParse(input).success);
  });

  test('have the same verdicts as the outcomes of Prescreen', () => {
    const prescreen = renovateBoard().phases.find(phase => phase.key === 'prescreen');
    assert.deepEqual(prescreen?.outcomes?.map(outcome => outcome.key), [...VERDICTS]);
  });

  test('have no code that changes something on GitHub, and nothing in the folder merges', () => {
    for (const name of readdirSync(import.meta.dirname).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'))) {
      const text = readFileSync(join(import.meta.dirname, name), 'utf8');
      assert.doesNotMatch(text, /pulls\.merge|repos\.merge|\bmutation\b|octokit\.request\(/, name);
      // Only the worker has the writes.
      if (name !== 'github-writes.ts') assert.doesNotMatch(text, /rest\.\w+\.(?!get|list|download)\w+/, name);
      if (name !== 'worker.ts') assert.doesNotMatch(text, /from '\.\/github-writes\.ts'/, name);
    }
  });
});
