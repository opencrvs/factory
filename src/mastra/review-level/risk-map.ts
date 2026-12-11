/**
 * The review levels of a pull request of the Factory GitHub App:
 * - `review:proof`: the proof in the description is enough.
 * - `review:marked`: a person reads the lines that the description marks.
 * - `review:full`: a person reads all the code.
 */
export const LEVELS = ['review:proof', 'review:marked', 'review:full'] as const;
export type ReviewLevel = (typeof LEVELS)[number];

export interface RiskArea {
  name: string;
  level: Exclude<ReviewLevel, 'review:proof'>;
  /** Why a person must read the code. */
  reason: string;
  /** Globs: "*" is any text in one folder name, "**" is any number of folders. */
  paths: string[];
}

export interface RiskMap {
  /** A pull request that changes more lines than this gets review:full. */
  sizeLimit: number;
  /** Files that do not count to the size limit. */
  sizeLimitIgnore: string[];
  areas: RiskArea[];
}

/**
 * The risk map of opencrvs-core. A pull request gets the highest level of
 * the areas that its changed files are in. The skill
 * `opencrvs-pr-description` names these areas for the agent, and a test
 * keeps the two the same.
 */
export const CORE_RISK_MAP: RiskMap = {
  sizeLimit: 400,
  sizeLimitIgnore: ['pnpm-lock.yaml', '**/__snapshots__/**'],
  areas: [
    {
      name: 'Database migrations and schema',
      level: 'review:full',
      reason: 'A migration or a schema change rewrites the stored data of every deployed country.',
      paths: ['packages/migration/**', 'packages/toolkit/src/migrations/**', 'packages/events/src/storage/postgres/**/schema/**'],
    },
    {
      name: 'How records are stored and indexed',
      level: 'review:full',
      reason: 'An error here can damage or lose records, or hide them from search.',
      paths: ['packages/events/src/storage/**', 'packages/events/src/service/indexing/**', 'packages/events/src/service/deduplication/**'],
    },
    {
      name: 'Authentication, scopes and request signing',
      level: 'review:full',
      reason: 'An error here can give access to the wrong users or expose personal data.',
      paths: [
        'packages/auth/**',
        'packages/events/src/service/auth/**',
        'packages/commons/src/**/scopes.ts',
        'packages/commons/src/request-signing/**',
        'packages/toolkit/src/scopes/**',
      ],
    },
    {
      name: 'The public API of @opencrvs/toolkit',
      level: 'review:full',
      reason: 'Country configs use these exports. A change can break a country at its next upgrade.',
      paths: ['packages/toolkit/src/**', 'packages/toolkit/package.json'],
    },
    {
      name: 'Dependencies',
      level: 'review:full',
      reason: 'A new or changed dependency runs in every service.',
      paths: ['**/package.json', 'pnpm-lock.yaml'],
    },
    {
      name: 'Infrastructure',
      level: 'review:full',
      reason: 'A change here can stop a deployed country from working.',
      paths: ['charts/**', '**/Dockerfile*', 'docker-compose*.yml'],
    },
    {
      name: 'CI and the merge gates',
      level: 'review:full',
      reason: 'A change here can weaken the checks that every pull request must pass.',
      paths: ['.github/workflows/**', '.github/scripts/**'],
    },
    {
      name: 'Context files for agents',
      level: 'review:marked',
      reason: 'These files guide every later agent run. A person checks that each fact is true, short and in the most specific file.',
      paths: ['**/AGENTS.md', '**/CLAUDE.md', 'CONTEXT.md', 'docs/coding-standards/**', 'docs/adr/**', 'docs/agents/**', '.claude/**'],
    },
  ],
};

/**
 * The sections of the description, in order, after the first line with the
 * level. The skill `opencrvs-pr-description` has the same headings, and a
 * test keeps the two the same.
 */
export const REQUIRED_SECTIONS = [
  'What changed',
  'Proof',
  'Root cause',
  'Affected versions',
  'Scope',
  'Review agent result',
  'What the factory learned',
];
