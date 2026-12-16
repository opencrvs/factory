import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HOTFIX_BOARD_KEY, HOTFIX_PHASES } from '../boards/hotfix.ts';
import { reasonToKeep, statusEvents, type StatusCard } from '../issue-status.ts';
import { DEFAULT_SECURITY_PROJECT, parseSecurityProject, SECURITY_PROJECT_STATUSES, securityStatusSteps } from './project-status.ts';

/** The options of the Status field on the Security project (opencrvs/17), in their order on 16 Dec 2026. */
const SECURITY_PROJECT_OPTIONS = [
  'Waiting for triage',
  'Backlog',
  'Ready for development',
  'Advisory drafted',
  'In development',
  'Development ready',
  'Waiting for disclosure',
  'Disclosed',
  'Waiting for release',
  'Already in a (future) release',
  'Waiting for advisory',
  'Released',
];

const SECURITY = { issues: { owner: 'opencrvs', repo: 'security' } };

test('each status is an option of the Security project, for a stage of the hotfix board', () => {
  const stages = new Set<string>(Object.values(HOTFIX_PHASES));
  for (const [stage, status] of Object.entries(SECURITY_PROJECT_STATUSES)) {
    assert.ok(stages.has(stage), `${stage} is a stage of the hotfix board`);
    assert.ok(SECURITY_PROJECT_OPTIONS.includes(status), `"${status}" is an option of the Status field`);
  }
});

test('the statuses go forward along the path of a security card, so the worker sets each one', () => {
  const path = [HOTFIX_PHASES.planning, HOTFIX_PHASES.build, HOTFIX_PHASES.forwardMerge, HOTFIX_PHASES.merging, HOTFIX_PHASES.disclosureWait, HOTFIX_PHASES.disclose, HOTFIX_PHASES.merging, HOTFIX_PHASES.done];
  let current: string | null = 'Backlog';
  const set: string[] = [];
  for (const stage of path) {
    const status = SECURITY_PROJECT_STATUSES[stage];
    if (!status || reasonToKeep(SECURITY_PROJECT_OPTIONS, current, status)) continue;
    set.push(status);
    current = status;
  }

  assert.deepEqual(set, ['In development', 'Waiting for disclosure', 'Disclosed', 'Waiting for release']);
});

test('a status that people set later, such as Released, stays', () => {
  for (const status of Object.values(SECURITY_PROJECT_STATUSES)) {
    assert.ok(reasonToKeep(SECURITY_PROJECT_OPTIONS, 'Released', status));
  }
});

test('the steps take only the cards on the hotfix board of the issues of the security repository', () => {
  const steps = securityStatusSteps(SECURITY);
  const at = '2026-12-16T13:37:14.982Z';
  const securityCard = (board: string, url = 'https://github.com/opencrvs/security/issues/137'): StatusCard => ({
    externalSource: { integrationId: 'github', type: 'issue', url },
    board,
    stageHistory: [{ stage: HOTFIX_PHASES.disclosureWait, enteredAt: at }],
  });
  const found = statusEvents({
    cards: [securityCard(HOTFIX_BOARD_KEY), securityCard('work'), securityCard(HOTFIX_BOARD_KEY, 'https://github.com/opencrvs/opencrvs-core/issues/14749')],
    pullRequests: [],
    from: new Date('2026-12-16T13:30:00Z'),
    to: new Date('2026-12-16T13:40:00Z'),
    steps,
  });

  assert.equal(steps.pullRequests, undefined, 'the worker reads no pull requests');
  assert.deepEqual(
    found.map(({ issue, status }) => `${issue.repo}#${issue.number} ${status}`),
    ['security#137 Waiting for disclosure'],
  );
});

test('parseSecurityProject reads FACTORY_HOTFIX_SECURITY_PROJECT', () => {
  assert.equal(DEFAULT_SECURITY_PROJECT, 'opencrvs/17');
  assert.deepEqual(parseSecurityProject({}), { owner: 'opencrvs', number: 17 });
  assert.deepEqual(parseSecurityProject({ FACTORY_HOTFIX_SECURITY_PROJECT: 'opencrvs/21' }), { owner: 'opencrvs', number: 21 });
  for (const off of ['off', 'OFF', 'false', '0', '', ' ']) assert.equal(parseSecurityProject({ FACTORY_HOTFIX_SECURITY_PROJECT: off }), null, off);
  assert.throws(() => parseSecurityProject({ FACTORY_HOTFIX_SECURITY_PROJECT: 'security' }), /FACTORY_HOTFIX_SECURITY_PROJECT has an incorrect value/);
});
