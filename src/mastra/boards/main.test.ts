import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { workSeedWithTriage } from '@mastra/factory';
import { workBoard } from '@mastra/factory/boards';
import { codeBehaviourConflicts, compileStoredBoard } from '@mastra/factory/boards/stored-board';

import { MAIN_INSTRUCTIONS, mainBoard } from './main.ts';

const board = mainBoard();

describe('the Main board', () => {
  test('passes the checks that factory.upsertBoard() runs for the work key', () => {
    assert.deepEqual(codeBehaviourConflicts(board, workBoard), []);
    assert.doesNotThrow(() => compileStoredBoard(board, workBoard));
  });

  test('has the stages that it had before the Automations board', () => {
    assert.equal(board.key, 'work');
    assert.equal(board.name, 'Main');
    assert.deepEqual(
      board.phases.map(({ key }) => key),
      ['intake', 'planning', 'execute', 'pr-review', 'done', 'canceled'],
    );
    for (const phase of board.phases) assert.ok(!phase.nextPhases?.includes('triage'), phase.key);
  });

  test('tells Building and Review to write and check the changelog entries with the opencrvs-changelog skill', () => {
    const seed = workSeedWithTriage().phases;
    for (const key of ['execute', 'pr-review'] as const) {
      const runner = board.phases.find(phase => phase.key === key)?.runner;
      assert.equal(runner?.instructions, MAIN_INSTRUCTIONS[key]);
      assert.match(MAIN_INSTRUCTIONS[key], /opencrvs-changelog/);
      assert.ok(MAIN_INSTRUCTIONS[key].length <= 1000, key);
      // The rest of the runner is the runner of Factory's Work board.
      assert.deepEqual({ ...runner, instructions: undefined }, { ...seed.find(phase => phase.key === key)?.runner, instructions: undefined });
    }
  });

  test('starts nothing on its own, and a person approves every plan', () => {
    for (const phase of board.phases) {
      assert.ok(!phase.autoStart, phase.key);
      assert.ok(!phase.autoStartWhen, phase.key);
    }
    assert.deepEqual(
      board.phases.find(({ key }) => key === 'planning')?.exitTool,
      workSeedWithTriage().phases.find(({ key }) => key === 'planning')?.exitTool,
    );
  });
});
