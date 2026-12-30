import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { compileStoredBoard } from '@mastra/factory/boards/stored-board';

import { WORKER_PHASES } from '../renovate/decide.ts';
import { RenovateIntegration } from '../renovate/integration.ts';
import { fakeOptions } from '../renovate/test-support.ts';
import { renovateBoard } from './renovate.ts';

const board = renovateBoard();
const prescreen = board.phases.find(phase => phase.key === 'prescreen');

describe('the Renovate board', () => {
  test('passes the checks that factory.upsertBoard() runs for a board with a new key', () => {
    assert.doesNotThrow(() => compileStoredBoard(board));
  });

  test('has the phases that the worker reads', () => {
    const keys = board.phases.map(phase => phase.key);
    for (const key of Object.values(WORKER_PHASES)) assert.ok(keys.includes(key), key);
  });

  test('has a skill that names each outcome and each tool', async () => {
    const skill = prescreen?.runner?.skill;
    assert.ok(skill);
    const text = readFileSync(join(import.meta.dirname, '..', 'factory-skills', skill, 'SKILL.md'), 'utf8');
    assert.match(text, new RegExp(`^---\nname: ${skill}\n`));
    const tools = await new RenovateIntegration(fakeOptions().options).agentTools();
    assert.deepEqual(Object.keys(tools), ['renovate_facts', 'renovate_verdict']);
    for (const name of [...Object.keys(tools), ...(prescreen?.outcomes ?? []).map(outcome => outcome.key)]) assert.ok(text.includes(`\`${name}\``), name);
  });
});
