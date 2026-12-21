import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { compileStoredBoard } from '@mastra/factory/boards/stored-board';

import { RELEASE_CONFIG } from '../release/config.ts';
import { RELEASE_BOARD_KEY, RELEASE_PHASES, releaseBoard, releaseInstructions } from './release.ts';

const board = releaseBoard(RELEASE_CONFIG);
const phase = (key: string) => {
  const found = board.phases.find(candidate => candidate.key === key);
  assert.ok(found, `The board has no phase "${key}".`);
  return found;
};
const SKILLS = join(import.meta.dirname, '..', 'factory-skills');

describe('the release board', () => {
  test('passes the checks that factory.upsertBoard() runs for a board with a new key', () => {
    assert.doesNotThrow(() => compileStoredBoard(board));
  });

  test('has its stages in order, and keeps the key of Intake that the card and the intake route of the Factory UI use', () => {
    assert.equal(board.key, RELEASE_BOARD_KEY);
    assert.equal(board.name, 'Release');
    assert.deepEqual(
      board.phases.map(({ key }) => key),
      ['backlog', 'prepare', 'release-pr', 'waiting-for-review', 'waiting-for-go', 'release', 'verify', 'follow-up', 'needs-person', 'done', 'canceled'],
    );
    assert.equal(board.phases[0]?.kind, 'resting');
    assert.equal(board.phases[0]?.name, 'Intake');
    for (const key of Object.values(RELEASE_PHASES)) phase(key);
    // The toolkit publish is a part of Release.
    assert.ok(!board.phases.some(({ key }) => key === 'toolkit'));
  });

  test('runs the agent phases in one session, with no pull request loop', () => {
    const working = board.phases.filter(({ kind }) => kind === 'working');
    assert.deepEqual(
      working.map(({ key }) => key),
      ['prepare', 'release-pr', 'release', 'verify'],
    );
    for (const { key, runner, tools } of working) {
      assert.equal(runner?.context, 'release', key);
      assert.ok(!tools?.length, key);
    }
  });

  test('starts the agent phases on their own, and only a person moves a card to Release', () => {
    for (const key of ['prepare', 'release-pr', 'release', 'verify']) assert.equal(phase(key).autoStart, true, key);
    const intoRelease = board.phases.filter(({ nextPhases }) => nextPhases?.includes('release')).map(({ key }) => key);
    assert.deepEqual(intoRelease, ['waiting-for-go', 'needs-person']);
    for (const { key, outcomes } of board.phases) assert.ok(!(outcomes ?? []).some(outcome => outcome.to === 'release'), `${key} has an outcome into Release`);
  });

  test('moves only to phases that exist, and each outcome is one of its moves', () => {
    const keys = new Set(board.phases.map(({ key }) => key));
    for (const { key, nextPhases, outcomes } of board.phases) {
      for (const next of nextPhases ?? []) assert.ok(keys.has(next), `${key} → ${next}`);
      for (const outcome of outcomes ?? []) assert.ok(nextPhases?.includes(outcome.to), `${key}: outcome ${outcome.key} → ${outcome.to}`);
    }
    assert.deepEqual(
      phase('prepare').outcomes?.map(({ key, to }) => `${key} → ${to}`),
      ['ready → release-pr', 'blocked → needs-person', 'rest → backlog'],
    );
    assert.deepEqual(
      phase('release-pr').outcomes?.map(({ key, to }) => `${key} → ${to}`),
      ['opened → waiting-for-review', 'reviewed → waiting-for-go', 'blocked → needs-person'],
    );
    assert.deepEqual(
      phase('release').outcomes?.map(({ key, to }) => `${key} → ${to}`),
      ['released → verify', 'stopped → needs-person', 'rest → backlog'],
    );
    assert.deepEqual(
      phase('verify').outcomes?.map(({ key, to }) => `${key} → ${to}`),
      ['verified → follow-up', 'failed → needs-person'],
    );
  });

  test('reaches Waiting for go only through the release pull request', () => {
    const intoGo = board.phases.filter(({ nextPhases }) => nextPhases?.includes('waiting-for-go')).map(({ key }) => key);
    assert.deepEqual(intoGo, ['release-pr', 'waiting-for-review', 'needs-person']);
    assert.ok(!phase('prepare').nextPhases?.includes('waiting-for-go'));
  });

  test('keeps the stage instructions within the limit of Factory, says never to merge, and runs skills that exist', () => {
    for (const [key, text] of Object.entries(releaseInstructions(RELEASE_CONFIG))) {
      assert.ok(text.length <= 1000, `${key} has ${text.length} characters`);
      assert.match(text, /Never merge a pull request/, key);
      assert.equal(phase(key).runner?.instructions, text, key);
      for (const [, skill] of text.matchAll(/load the ([a-z0-9-]+) skill/gi)) {
        assert.ok(existsSync(join(SKILLS, skill!, 'SKILL.md')), `${key} loads ${skill}`);
      }
    }
    for (const { key, runner } of board.phases) {
      if (runner?.skill) assert.ok(existsSync(join(SKILLS, runner.skill, 'SKILL.md')), `${key} runs ${runner.skill}`);
    }
  });
});
