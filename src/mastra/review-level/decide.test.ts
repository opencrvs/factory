import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { approvers, decide, globToRegExp, parseReviewers, sectionText, type ChangedFile, type Review } from './decide.ts';
import { CORE_RISK_MAP, REQUIRED_SECTIONS, type ReviewLevel } from './risk-map.ts';

const REVIEWERS = ['rikukissa', 'naftis'];

/** A description with every section filled. */
function body(level: ReviewLevel = 'review:proof', overrides: Record<string, string> = {}): string {
  const sections: Record<string, string> = Object.fromEntries(REQUIRED_SECTIONS.map(heading => [heading, `Text for ${heading}.`]));
  Object.assign(sections, overrides);
  return [
    `Review level: \`${level}\`. The reason.`,
    '',
    ...Object.entries(sections).flatMap(([heading, text]) => [`## ${heading}`, '', text, '']),
  ].join('\n');
}

const file = (filename: string, lines = 10): ChangedFile => ({ filename, additions: lines, deletions: 0 });

function run(overrides: Partial<Parameters<typeof decide>[0]> = {}) {
  return decide({
    files: [file('packages/client/src/views/Example.test.tsx')],
    body: body(),
    labels: [],
    reviews: [],
    map: CORE_RISK_MAP,
    sections: REQUIRED_SECTIONS,
    reviewers: REVIEWERS,
    ...overrides,
  });
}

describe('globToRegExp', () => {
  const cases: Array<[string, string, boolean]> = [
    ['**/package.json', 'package.json', true],
    ['**/package.json', 'packages/auth/package.json', true],
    ['packages/auth/**', 'packages/auth/src/index.ts', true],
    ['packages/auth/**', 'packages/authz/src/index.ts', false],
    ['**/Dockerfile*', 'packages/Dockerfile.base', true],
    ['docker-compose*.yml', 'docker-compose.dev.yml', true],
    ['packages/commons/src/**/scopes.ts', 'packages/commons/src/users/scopes.ts', true],
    ['packages/events/src/storage/postgres/**/schema/**', 'packages/events/src/storage/postgres/events/schema/Database.ts', true],
    ['CONTEXT.md', 'docs/CONTEXT.md', false],
  ];
  for (const [glob, name, expected] of cases) {
    test(`${glob} ${expected ? 'matches' : 'does not match'} ${name}`, () => {
      assert.equal(globToRegExp(glob).test(name), expected);
    });
  }
});

describe('decide', () => {
  test('a change in no area of the risk map gets review:proof', () => {
    assert.deepEqual(run(), { level: 'review:proof', reasons: [], failures: [] });
  });

  test('a change to a context file gets review:marked, and the Scope must name it', () => {
    const files = [file('packages/events/AGENTS.md', 3), file('packages/client/src/a.ts')];

    const unnamed = run({ files, body: body('review:marked') });
    const named = run({ files, body: body('review:marked', { Scope: 'Read packages/events/AGENTS.md lines 10–12: a new fact.' }) });

    assert.equal(unnamed.level, 'review:marked');
    assert.match(unnamed.failures.join(), /does not name: packages\/events\/AGENTS.md/);
    assert.deepEqual(named.failures, []);
  });

  test('a migration gets review:full, which waits for an approval from a listed reviewer', () => {
    const files = [file('packages/migration/src/migrations/events/20261211-x.ts')];
    const approval = (user: string): Review => ({ user, state: 'APPROVED', submittedAt: '2026-12-11T10:00:00Z' });

    const waiting = run({ files, body: body('review:full') });
    const notListed = run({ files, body: body('review:full'), reviews: [approval('someone-else')] });
    const approved = run({ files, body: body('review:full'), reviews: [approval('naftis')] });

    assert.equal(waiting.level, 'review:full');
    assert.match(waiting.failures.join(), /waits for an approval/);
    assert.match(notListed.failures.join(), /waits for an approval/);
    assert.deepEqual(approved.failures, []);
  });

  test('a diff over the size limit, or the label "risk: high", gives review:full', () => {
    const big = run({ files: [file('packages/client/src/a.ts', 401)], body: body('review:full') });
    const lockFile = run({ files: [file('packages/client/src/a.ts', 10), file('pnpm-lock.yaml', 5000)] });
    const risky = run({ labels: ['risk: high'], body: body('review:full') });

    assert.equal(big.level, 'review:full');
    assert.match(big.reasons.join(), /changes 401 lines/);
    // pnpm-lock.yaml does not count to the limit, but it is in the area "Dependencies".
    assert.equal(lockFile.reasons.some(reason => / lines,/.test(reason)), false);
    assert.equal(risky.level, 'review:full');
    assert.match(risky.reasons.join(), /risk: high/);
  });

  test('the description can raise the level, but never lower it', () => {
    const raised = run({ body: body('review:marked') });
    const lowered = run({ files: [file('.github/workflows/x.yml')], body: body('review:proof') });

    assert.equal(raised.level, 'review:marked');
    assert.match(raised.reasons.join(), /raises the level/);
    assert.equal(lowered.level, 'review:full');
    assert.match(lowered.failures.join(), /first line says review:proof, but the changes need review:full/);
  });

  test('the description must start with the level and have each section with text', () => {
    const noLevel = run({ body: body().replace(/^Review level.*\n/, '') });
    const empty = run({ body: body('review:proof', { Proof: '<!-- Give each proof. -->' }) });
    const missing = run({ body: body().replace('## Root cause', '## Cause') });

    assert.match(noLevel.failures.join(), /first line of the description must give the review level/);
    assert.deepEqual(empty.failures, ['The section "## Proof" is empty.']);
    assert.deepEqual(missing.failures, ['The description has no section "## Root cause".']);
  });
});

describe('sectionText', () => {
  test('returns the text up to the next section, without comments', () => {
    const text = '## Proof\n\n<!-- a hint -->\nThe run.\n\n## Scope\n\nB';
    assert.equal(sectionText(text, 'Proof'), 'The run.');
    assert.equal(sectionText(text, 'Root cause'), null);
  });
});

describe('approvers', () => {
  test('a later "changes requested" or a dismissal cancels an approval', () => {
    const reviews: Review[] = [
      { user: 'a', state: 'APPROVED', submittedAt: '2026-12-11T10:00:00Z' },
      { user: 'a', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-11T11:00:00Z' },
      { user: 'b', state: 'APPROVED', submittedAt: '2026-12-11T10:00:00Z' },
      { user: 'b', state: 'COMMENTED', submittedAt: '2026-12-11T12:00:00Z' },
      { user: 'c', state: 'APPROVED', submittedAt: '2026-12-11T10:00:00Z' },
      { user: 'c', state: 'DISMISSED', submittedAt: '2026-12-11T12:00:00Z' },
    ];
    assert.deepEqual(approvers(reviews), ['b']);
  });
});

describe('parseReviewers', () => {
  test('reads the REVIEWERS line of claude-review.yml', () => {
    assert.deepEqual(parseReviewers('env:\n  # who\n  REVIEWERS: rikukissa cibelius naftis\n  INFRA_REVIEWER: x\n'), ['rikukissa', 'cibelius', 'naftis']);
    assert.deepEqual(parseReviewers('env: {}'), []);
  });
});
