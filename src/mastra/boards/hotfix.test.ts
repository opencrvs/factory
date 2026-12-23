import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { compileStoredBoard } from '@mastra/factory/boards/stored-board';

import { CONFIG, SECURITY_CONFIG } from '../hotfix/test-support.ts';
import { HOTFIX_BOARD_KEY, HOTFIX_PHASES, hotfixBoard, hotfixInstructions } from './hotfix.ts';

const board = hotfixBoard(SECURITY_CONFIG);
const phase = (key: string) => {
  const found = board.phases.find(candidate => candidate.key === key);
  assert.ok(found, `The board has no phase "${key}".`);
  return found;
};
const SKILLS = join(import.meta.dirname, '..', 'factory-skills');
const BUILT_IN = join(import.meta.dirname, '..', '..', '..', 'node_modules', '@mastra', 'factory', 'factory-skills');
const SRC = join(import.meta.dirname, '..');

describe('the hotfix board', () => {
  test('passes the checks that factory.upsertBoard() runs for a board with a new key', () => {
    assert.doesNotThrow(() => compileStoredBoard(board));
  });

  test('has its stages in order, and the end phases in the order that Factory reads', () => {
    assert.equal(board.key, HOTFIX_BOARD_KEY);
    assert.equal(board.name, 'Hotfix');
    assert.deepEqual(
      board.phases.map(({ key }) => key),
      ['intake', 'check', 'planning', 'execute', 'pr-review', 'embargo-review', 'forward-merge', 'merging', 'disclosure', 'disclose', 'needs-person', 'release', 'done', 'canceled'],
    );
    assert.equal(board.phases[0]?.kind, 'resting');
    for (const key of ['embargo-review', 'merging', 'disclosure', 'needs-person']) assert.equal(phase(key).kind, 'resting', key);
    // A merge sends a card to the first terminal phase, a closed pull request card to the second.
    assert.deepEqual(
      board.phases.filter(({ kind }) => kind === 'terminal').map(({ key }) => key),
      ['done', 'canceled'],
    );
    for (const key of Object.values(HOTFIX_PHASES)) phase(key);
  });

  test('has one pull request loop, whose build phase is Building', () => {
    const review = phase('pr-review');
    assert.equal(review.runner?.context, 'review');
    assert.ok(review.tools?.includes('factory_review_source'));
    // Factory takes as the build phase the last other working phase that can move into the review phase.
    const builders = board.phases.filter(({ kind, key, nextPhases }) => kind === 'working' && key !== 'pr-review' && nextPhases?.includes('pr-review'));
    assert.deepEqual(
      builders.map(({ key }) => key),
      ['execute'],
    );
    // Factory takes as the triage phase the first working phase that neither builds nor reviews.
    assert.equal(board.phases.find(({ kind }) => kind === 'working')?.key, 'check');
  });

  test('starts Check and Forward merge on their own, and Release only when a person moves a card there', () => {
    assert.equal(phase('check').autoStart, true);
    assert.equal(phase('forward-merge').autoStart, true);
    // Disclose starts when a card enters it, and only a person moves a card there: from Waiting for disclosure or Needs a person.
    assert.equal(phase('disclose').autoStart, true);
    const intoDisclose = board.phases.filter(({ nextPhases }) => nextPhases?.includes('disclose')).map(({ key }) => key);
    assert.deepEqual(intoDisclose, ['disclosure', 'needs-person']);
    for (const { key, outcomes } of board.phases) assert.ok(!(outcomes ?? []).some(outcome => outcome.to === 'disclose'), `${key} has an outcome into Disclose`);
    assert.ok(!phase('release').autoStart);
    // Planning approves its own plan, and Planning and Building start on their own. People still merge every pull request.
    assert.equal(phase('planning').autoStart, true);
    assert.equal(phase('execute').autoStart, true);
    assert.deepEqual(phase('planning').exitTool, { id: 'submit_plan', autoApprove: true });
    // Only a person reaches Release: from Intake or Needs a person.
    const intoRelease = board.phases.filter(({ nextPhases }) => nextPhases?.includes('release')).map(({ key }) => key);
    assert.deepEqual(intoRelease, ['intake', 'needs-person']);
  });

  test('lets the GitHub rules make their moves', () => {
    for (const from of ['execute', 'pr-review', 'needs-person']) assert.ok(phase(from).nextPhases?.includes('forward-merge'), `${from} → forward-merge`);
    assert.ok(phase('merging').nextPhases?.includes('done'));
    for (const from of ['execute', 'pr-review', 'merging', 'disclosure']) assert.ok(phase(from).nextPhases?.includes('needs-person'), `${from} → needs-person`);
    for (const from of ['merging', 'needs-person', 'forward-merge']) assert.ok(phase(from).nextPhases?.includes('disclosure'), `${from} → disclosure`);
    assert.ok(phase('canceled').nextPhases?.includes('check'));
  });

  test('moves only to phases that exist, and each outcome is one of its moves', () => {
    const keys = new Set(board.phases.map(({ key }) => key));
    for (const { key, nextPhases, outcomes } of board.phases) {
      for (const next of nextPhases ?? []) assert.ok(keys.has(next), `${key} → ${next}`);
      for (const outcome of outcomes ?? []) assert.ok(nextPhases?.includes(outcome.to), `${key}: outcome ${outcome.key} → ${outcome.to}`);
    }
  });

  test('keeps the stage instructions within the limit of Factory, says never to merge, and each named skill exists', () => {
    for (const [key, text] of Object.entries(hotfixInstructions(SECURITY_CONFIG))) {
      assert.ok(text.length <= 1000, `${key} has ${text.length} characters`);
      assert.match(text, /Never merge a pull request/, key);
      assert.equal(phase(key).runner?.instructions, text, key);
      for (const [, skill] of text.matchAll(/load the ([a-z0-9-]+) skill/gi)) {
        assert.ok(existsSync(join(SKILLS, skill!, 'SKILL.md')), `${key} loads ${skill}`);
      }
    }
  });

  test('runs skills that exist in this repository or in Factory', () => {
    for (const { key, runner } of board.phases) {
      if (!runner?.skill) continue;
      assert.ok(existsSync(join(SKILLS, runner.skill, 'SKILL.md')) || existsSync(join(BUILT_IN, runner.skill, 'SKILL.md')), `${key} runs ${runner.skill}`);
    }
  });

  test('names the security repositories only when the security mode is on', () => {
    assert.match(board.description ?? '', /opencrvs\/opencrvs-embargo/);
    assert.match(hotfixInstructions(SECURITY_CONFIG).execute, /opencrvs\/opencrvs-embargo/);
    assert.doesNotMatch(hotfixBoard(CONFIG).description ?? '', /embargo/);
    assert.doesNotMatch(hotfixInstructions(CONFIG).execute, /embargo/);
    assert.doesNotThrow(() => compileStoredBoard(hotfixBoard(CONFIG)));
  });

  test('names the supported lines from the configuration', () => {
    const other = hotfixBoard({ ...CONFIG, supportedLines: ['2.1.x', '2.2.x'] });
    assert.match(other.description ?? '', /2.1.x, 2.2.x/);
    assert.match(other.phases.find(({ key }) => key === 'check')?.runner?.instructions ?? '', /2.1.x, 2.2.x/);
  });
});

describe('the hotfix code and skills', () => {
  test('never force-push and never publish the advisory', () => {
    for (const skill of ['opencrvs-hotfix', 'opencrvs-hotfix-forward-merge', 'opencrvs-hotfix-disclose']) {
      const text = readFileSync(join(SKILLS, skill, 'SKILL.md'), 'utf8');
      assert.doesNotMatch(text, /push (--force|-f)\b/, skill);
    }
    assert.match(readFileSync(join(SKILLS, 'opencrvs-hotfix-disclose', 'SKILL.md'), 'utf8'), /Never publish, change or request the security advisory/);
  });

  test('never merge a pull request', () => {
    const code = readdirSync(join(SRC, 'hotfix'))
      .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'test-support.ts')
      .map(name => [name, readFileSync(join(SRC, 'hotfix', name), 'utf8')] as const);
    for (const [name, text] of code) {
      assert.doesNotMatch(text, /pulls\.merge|\/merge['"`]|mergePullRequest|enablePullRequestAutoMerge|merge_method/, name);
    }
    for (const skill of ['opencrvs-hotfix', 'opencrvs-hotfix-check', 'opencrvs-hotfix-forward-merge', 'opencrvs-hotfix-disclose', 'opencrvs-hotfix-release']) {
      const text = readFileSync(join(SKILLS, skill, 'SKILL.md'), 'utf8');
      assert.doesNotMatch(text, /gh pr merge|--auto\b/, skill);
    }
    for (const skill of ['opencrvs-hotfix', 'opencrvs-hotfix-forward-merge', 'opencrvs-hotfix-disclose', 'opencrvs-hotfix-release']) {
      assert.match(readFileSync(join(SKILLS, skill, 'SKILL.md'), 'utf8'), /Never merge a pull request/, skill);
    }
  });
});
