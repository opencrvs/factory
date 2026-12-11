import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { workSeedWithTriage } from '@mastra/factory';
import { workBoard } from '@mastra/factory/boards';
import { codeBehaviourConflicts, compileStoredBoard } from '@mastra/factory/boards/stored-board';

import { automatedCardRule, metaBoard, metaInstructions } from './meta.ts';

const LOGIN = 'opencrvs-factory[bot]';
const board = metaBoard(LOGIN);
const phase = (key: string) => {
  const found = board.phases.find(candidate => candidate.key === key);
  assert.ok(found, `The board has no phase "${key}".`);
  return found;
};

describe('the Meta board', () => {
  test('passes the checks that factory.upsertBoard() runs for the work key', () => {
    assert.deepEqual(codeBehaviourConflicts(board, workBoard), []);
    assert.doesNotThrow(() => compileStoredBoard(board, workBoard));
  });

  test('has the shared stages in order', () => {
    assert.equal(board.key, 'work');
    assert.equal(board.name, 'Meta');
    assert.deepEqual(
      board.phases.map(({ key }) => key),
      ['intake', 'triage', 'root-cause', 'planning', 'execute', 'pr-review', 'needs-person', 'done', 'canceled'],
    );
    assert.equal(board.phases[0]?.kind, 'resting');
    assert.equal(phase('needs-person').kind, 'resting');
  });

  test('keeps every move of Factory\'s Work board, because Work\'s code rules need them', () => {
    for (const seedPhase of workSeedWithTriage().phases) {
      const ours = phase(seedPhase.key);
      assert.equal(ours.kind, seedPhase.kind, seedPhase.key);
      for (const next of seedPhase.nextPhases ?? []) assert.ok(ours.nextPhases?.includes(next), `${seedPhase.key} → ${next}`);
    }
  });

  test('moves only to phases that exist, and each outcome is a move of its phase', () => {
    const keys = new Set(board.phases.map(({ key }) => key));
    for (const { key, nextPhases, outcomes } of board.phases) {
      for (const next of nextPhases ?? []) assert.ok(keys.has(next), `${key} → ${next}`);
      for (const outcome of outcomes ?? []) assert.ok(nextPhases?.includes(outcome.to), `${key}: outcome ${outcome.key} → ${outcome.to}`);
      assert.equal(new Set((outcomes ?? []).map(outcome => outcome.key)).size, (outcomes ?? []).length, `${key}: outcome keys are unique`);
    }
  });

  test('starts Triage, Root cause, Planning and Review on their own only for automated cards', () => {
    const automated = automatedCardRule(LOGIN);
    for (const key of ['triage', 'root-cause', 'planning', 'pr-review']) {
      assert.equal(phase(key).autoStart, true, key);
      assert.deepEqual(phase(key).autoStartWhen, automated, key);
    }
    assert.ok(!phase('execute').autoStart);
    assert.deepEqual(automated.conditions, [
      { field: 'item.labels', operator: 'in', value: ['source:flaky-e2e'] },
      { field: 'item.author', operator: 'equals', value: LOGIN },
    ]);
  });

  test('approves the plan of an automated card, and a person approves every other plan', () => {
    assert.deepEqual(phase('planning').exitTool, { id: 'submit_plan', autoApprove: true, autoApproveWhen: automatedCardRule(LOGIN) });
  });

  test('can send a card to a person from every working stage', () => {
    for (const key of ['triage', 'root-cause', 'planning', 'execute', 'pr-review']) assert.ok(phase(key).nextPhases?.includes('needs-person'), key);
  });

  test('keeps the stage instructions within the limit of Factory, and each has the learning rule', () => {
    for (const [key, text] of Object.entries(metaInstructions(LOGIN))) {
      assert.ok(text.length <= 1000, `${key} has ${text.length} characters`);
      assert.match(text, /Learning rule/, key);
      assert.equal(phase(key).runner?.instructions, text, key);
      for (const [, skill] of text.matchAll(/load the ([a-z0-9-]+) skill/gi)) {
        assert.ok(existsSync(join(import.meta.dirname, '..', 'factory-skills', skill!, 'SKILL.md')), `${key} loads ${skill}`);
      }
    }
  });

  test('each folder skill names itself, and each skill that a skill loads exists', () => {
    const skills = join(import.meta.dirname, '..', 'factory-skills');
    for (const name of readdirSync(skills)) {
      const text = readFileSync(join(skills, name, 'SKILL.md'), 'utf8');
      assert.match(text, new RegExp(`^---\\nname: ${name}\\n`), name);
      for (const [, loaded] of text.matchAll(/Load the `([a-z0-9-]+)` skill/g)) {
        assert.ok(existsSync(join(skills, loaded!, 'SKILL.md')), `${name} loads ${loaded}`);
      }
    }
  });

  test('runs skills that exist in this repository or in Factory', () => {
    for (const { key, runner } of board.phases) {
      if (!runner?.skill) continue;
      const folder = join(import.meta.dirname, '..', 'factory-skills', runner.skill, 'SKILL.md');
      const builtIn = join(import.meta.dirname, '..', '..', '..', 'node_modules', '@mastra', 'factory', 'factory-skills', runner.skill, 'SKILL.md');
      assert.ok(existsSync(folder) || existsSync(builtIn), `${key} runs ${runner.skill}`);
      if (existsSync(folder)) assert.match(readFileSync(folder, 'utf8'), new RegExp(`^---\\nname: ${runner.skill}\\n`), `${runner.skill} names itself`);
    }
  });
});
