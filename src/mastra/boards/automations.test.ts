import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { compileStoredBoard } from '@mastra/factory/boards/stored-board';

import { AUTOMATIONS_BOARD_KEY, automationsBoard, automationsInstructions, isAutomatedWorkItem } from './automations.ts';

const LOGIN = 'opencrvs-factory[bot]';
const board = automationsBoard();
const phase = (key: string) => {
  const found = board.phases.find(candidate => candidate.key === key);
  assert.ok(found, `The board has no phase "${key}".`);
  return found;
};
const WORKING = ['triage', 'root-cause', 'planning', 'execute', 'pr-review'];
const SKILLS = join(import.meta.dirname, '..', 'factory-skills');

describe('the Automations board', () => {
  test('passes the checks that factory.upsertBoard() runs for a board with a new key', () => {
    assert.doesNotThrow(() => compileStoredBoard(board));
  });

  test('has the shared stages in order, and the end phases in the order that Factory reads', () => {
    assert.equal(board.key, AUTOMATIONS_BOARD_KEY);
    assert.equal(board.name, 'Automations');
    assert.deepEqual(
      board.phases.map(({ key }) => key),
      ['intake', 'triage', 'root-cause', 'planning', 'execute', 'pr-review', 'needs-person', 'done', 'canceled'],
    );
    assert.equal(board.phases[0]?.kind, 'resting');
    assert.equal(phase('needs-person').kind, 'resting');
    // A merge sends a card to the first terminal phase, a closed pull request card to the second.
    assert.deepEqual(
      board.phases.filter(({ kind }) => kind === 'terminal').map(({ key }) => key),
      ['done', 'canceled'],
    );
  });

  test('starts every working stage on its own, for every card, and approves its own plans', () => {
    for (const key of WORKING) {
      assert.equal(phase(key).kind, 'working', key);
      assert.equal(phase(key).autoStart, true, key);
      assert.ok(!phase(key).autoStartWhen, key);
    }
    assert.deepEqual(phase('planning').exitTool, { id: 'submit_plan', autoApprove: true });
  });

  test('has a pull request loop: a review phase in the review context that grants factory_review_source', () => {
    const review = phase('pr-review');
    assert.equal(review.runner?.context, 'review');
    assert.ok(review.tools?.includes('factory_review_source'));
    assert.ok(review.tools?.includes('factory_record_review_verdict'));
    assert.ok(phase('execute').nextPhases?.includes('pr-review'));
  });

  test('moves only to phases that exist, and can send a card to a person from every working stage', () => {
    const keys = new Set(board.phases.map(({ key }) => key));
    for (const { key, nextPhases, outcomes } of board.phases) {
      for (const next of nextPhases ?? []) assert.ok(keys.has(next), `${key} → ${next}`);
      for (const outcome of outcomes ?? []) assert.ok(nextPhases?.includes(outcome.to), `${key}: outcome ${outcome.key} → ${outcome.to}`);
    }
    for (const key of WORKING) assert.ok(phase(key).nextPhases?.includes('needs-person'), key);
  });

  test('keeps the stage instructions within the limit of Factory, each with the learning rule, and each named skill exists', () => {
    for (const [key, text] of Object.entries(automationsInstructions())) {
      assert.ok(text.length <= 1000, `${key} has ${text.length} characters`);
      assert.match(text, /Learning rule/, key);
      assert.equal(phase(key).runner?.instructions, text, key);
      for (const [, skill] of text.matchAll(/load the ([a-z0-9-]+) skill/gi)) {
        assert.ok(existsSync(join(SKILLS, skill!, 'SKILL.md')), `${key} loads ${skill}`);
      }
    }
  });

  test('runs skills that exist in this repository or in Factory', () => {
    for (const { key, runner } of board.phases) {
      if (!runner?.skill) continue;
      const folder = join(SKILLS, runner.skill, 'SKILL.md');
      const builtIn = join(import.meta.dirname, '..', '..', '..', 'node_modules', '@mastra', 'factory', 'factory-skills', runner.skill, 'SKILL.md');
      assert.ok(existsSync(folder) || existsSync(builtIn), `${key} runs ${runner.skill}`);
    }
  });

  test('each folder skill names itself, and each skill that a skill loads exists', () => {
    for (const name of readdirSync(SKILLS)) {
      const text = readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8');
      assert.match(text, new RegExp(`^---\\nname: ${name}\\n`), name);
      for (const [, loaded] of text.matchAll(/Load the `([a-z0-9-]+)` skill/g)) {
        assert.ok(existsSync(join(SKILLS, loaded!, 'SKILL.md')), `${name} loads ${loaded}`);
      }
    }
  });
});

describe('isAutomatedWorkItem', () => {
  test('is true for an issue that the Factory app filed', () => {
    const core = { url: 'https://github.com/opencrvs/opencrvs-core/issues/1', labels: ['trivy'] };
    assert.equal(isAutomatedWorkItem({ ...core, author: LOGIN }, LOGIN), true);
    assert.equal(isAutomatedWorkItem({ ...core, author: 'riku' }, LOGIN), false);
    assert.equal(isAutomatedWorkItem({ ...core, author: null }, LOGIN), false);
  });

  test('is true for an issue of the Trivy scan, which a person token files in the security repository', () => {
    const url = 'https://github.com/opencrvs/security/issues/151';
    assert.equal(isAutomatedWorkItem({ author: 'riku', url, labels: ['trivy'] }, LOGIN), true);
    assert.equal(isAutomatedWorkItem({ author: 'riku', url, labels: ['security-scan'] }, LOGIN), false);
  });
});
