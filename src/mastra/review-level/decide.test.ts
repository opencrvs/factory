import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  approvers,
  decide,
  firstAddedLine,
  globToRegExp,
  parseReviewers,
  renderCallout,
  sectionText,
  statedLevel,
  withCallout,
  type ChangedFile,
  type Review,
} from './decide.ts';
import { CORE_RISK_MAP, REQUIRED_SECTIONS, type ReviewLevel } from './risk-map.ts';

const REVIEWERS = ['rikukissa', 'naftis'];

/** A description with the callout and every section filled. */
function body(level: ReviewLevel | null = 'review:proof', overrides: Record<string, string> = {}): string {
  const sections: Record<string, string> = Object.fromEntries(REQUIRED_SECTIONS.map(heading => [heading, `Text for ${heading}.`]));
  Object.assign(sections, overrides);
  return [
    ...(level ? [renderCallout(level, 'The reason.'), ''] : []),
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

describe('the callout', () => {
  test('gives each level its GitHub alert type', () => {
    assert.equal(renderCallout('review:proof', ''), '> [!TIP]\n> Review level: proof. The proof in the description is enough, so no code reading is needed.');
    assert.equal(renderCallout('review:marked', ''), '> [!IMPORTANT]\n> Review level: marked. Read only the lines that the review comments of the factory mark.');
    assert.equal(renderCallout('review:full', 'A migration changes stored data.'), '> [!WARNING]\n> Review level: full. Read all the code. A migration changes stored data.');
  });

  test('statedLevel reads the callout, and the first line of older descriptions', () => {
    assert.deepEqual(statedLevel(body('review:marked')), { level: 'review:marked', format: 'callout' });
    assert.deepEqual(statedLevel('Review level: `review:full`. A reason.\n\n## What changed'), { level: 'review:full', format: 'line' });
    assert.equal(statedLevel('## What changed\n\nText'), null);
    assert.equal(statedLevel(null), null);
  });

  test('withCallout replaces the callout or the old line, or puts the callout at the top', () => {
    const replaced = withCallout(body('review:proof'), 'review:full', 'Too large.');
    const fromLine = withCallout('Review level: `review:marked`. AGENTS.md changes.\n\n## What changed\n\nText', 'review:marked', '');
    const added = withCallout('## What changed\n\nText', 'review:proof', '');

    assert.match(replaced, /^> \[!WARNING\]\n> Review level: full\. Read all the code\. Too large\.\n\n## What changed/);
    assert.equal((replaced.match(/Review level:/g) ?? []).length, 1);
    assert.match(fromLine, /^> \[!IMPORTANT\]\n> Review level: marked\.[^\n]*\n\n## What changed\n\nText\n$/);
    assert.match(added, /^> \[!TIP\]\n> Review level: proof\.[^\n]*\n\n## What changed/);
  });
});

describe('firstAddedLine', () => {
  test('gives the line number of the first added line in the new file', () => {
    const patch = ['@@ -10,4 +10,5 @@ describe', ' context', '-removed', ' context', '+added', ' context'].join('\n');
    assert.equal(firstAddedLine(patch), 12);
    assert.equal(firstAddedLine('@@ -0,0 +1,2 @@\n+first\n+second'), 1);
    assert.equal(firstAddedLine('@@ -3,2 +3,1 @@\n context\n-removed'), null);
    assert.equal(firstAddedLine(undefined), null);
  });
});

describe('decide', () => {
  test('a change in no area of the risk map gets review:proof', () => {
    assert.deepEqual(run(), { level: 'review:proof', reasons: [], failures: [], stated: 'review:proof', risky: [] });
  });

  test('a change to a context file gets review:marked, and the file is risky', () => {
    const result = run({ files: [file('packages/events/AGENTS.md', 3), file('packages/client/src/a.ts')], body: body('review:marked') });

    assert.equal(result.level, 'review:marked');
    assert.deepEqual(
      result.risky.map(({ filename, area }) => `${filename} ${area.name}`),
      ['packages/events/AGENTS.md Context files for agents'],
    );
    assert.deepEqual(result.failures, []);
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

  test('the callout can raise the level, but never lower it', () => {
    const raised = run({ body: body('review:marked') });
    const lowered = run({ files: [file('.github/workflows/x.yml')], body: body('review:proof') });
    const missing = run({ body: body(null) });

    assert.equal(raised.level, 'review:marked');
    assert.match(raised.reasons.join(), /raises the level/);
    assert.deepEqual([lowered.level, lowered.stated], ['review:full', 'review:proof']);
    assert.deepEqual([missing.level, missing.stated, missing.failures], ['review:proof', null, []]);
  });

  test('the description must have each section with text', () => {
    const empty = run({ body: body('review:proof', { Proof: '<!-- Give each proof. -->' }) });
    const missing = run({ body: body().replace('## Root cause', '## Cause') });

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
