import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, test } from 'node:test';

import { renderCallout, type ChangedFile, type Review } from './decide.ts';
import { createReviewLevelSweep, statusOf, type OpenPullRequest, type ReviewLevelGithub } from './review-level.ts';
import { CORE_RISK_MAP, REQUIRED_SECTIONS, type ReviewLevel } from './risk-map.ts';

const APP = 'opencrvs-factory[bot]';
const WORKFLOW = 'env:\n  REVIEWERS: rikukissa naftis\n';

function body(level: ReviewLevel | null, top?: string): string {
  return [
    ...(top ? [top, ''] : level ? [renderCallout(level, 'The reason.'), ''] : []),
    ...REQUIRED_SECTIONS.flatMap(heading => [`## ${heading}`, '', `Text for ${heading}.`, '']),
  ].join('\n');
}

const testFile: ChangedFile = { filename: 'packages/client/src/a.test.ts', additions: 5, deletions: 0, patch: '@@ -1,1 +1,2 @@\n line\n+added' };
const agentsFile: ChangedFile = { filename: 'packages/testland/AGENTS.md', additions: 3, deletions: 0, patch: '@@ -20,2 +20,5 @@\n a\n b\n+fact one\n+fact two\n+fact three' };
const migrationFile: ChangedFile = { filename: 'packages/migration/src/migrations/events/x.ts', additions: 9, deletions: 0, patch: '@@ -0,0 +1,9 @@\n+export {}' };

class FakeGithub implements ReviewLevelGithub {
  pulls: OpenPullRequest[] = [];
  fileLists = new Map<number, ChangedFile[]>();
  reviewLists = new Map<number, Review[]>();
  lineComments = new Map<number, Array<{ path: string; user: string }>>();
  bodies: Array<{ number: number; body: string }> = [];
  posted: Array<{ number: number; sha: string; path: string; line: number; body: string }> = [];
  statuses: Array<{ sha: string; state: string; description: string }> = [];
  canWriteStatus = true;
  calls = 0;

  async openPullRequests() {
    this.calls++;
    return this.pulls;
  }
  async files(number: number) {
    this.calls++;
    return this.fileLists.get(number) ?? [];
  }
  async reviews(number: number) {
    this.calls++;
    return this.reviewLists.get(number) ?? [];
  }
  async claudeReviewWorkflow() {
    this.calls++;
    return WORKFLOW;
  }
  async setBody(number: number, newBody: string) {
    this.bodies.push({ number, body: newBody });
    const pull = this.pulls.find(candidate => candidate.number === number);
    if (pull) Object.assign(pull, { body: newBody, updatedAt: `${pull.updatedAt}+edit` });
  }
  async reviewComments(number: number) {
    return this.lineComments.get(number) ?? [];
  }
  async commentOnLines(number: number, sha: string, comments: Array<{ path: string; line: number; body: string }>) {
    for (const comment of comments) {
      this.posted.push({ number, sha, ...comment });
      this.lineComments.set(number, [...(this.lineComments.get(number) ?? []), { path: comment.path, user: APP }]);
    }
  }
  async setStatus(sha: string, status: { state: string; description: string }) {
    if (!this.canWriteStatus) throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
    this.statuses.push({ sha, ...status });
  }
}

function pull(number: number, overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    number,
    url: `https://github.com/opencrvs/opencrvs-core/pull/${number}`,
    author: APP,
    headSha: `sha-${number}`,
    body: body('review:proof'),
    labels: [],
    updatedAt: '2026-12-11T10:00:00Z',
    ...overrides,
  };
}

let github: FakeGithub;
let time: number;
const sweep = () => createReviewLevelSweep({ github, appLogin: APP, map: CORE_RISK_MAP, sections: REQUIRED_SECTIONS, now: () => time });

beforeEach(() => {
  github = new FakeGithub();
  time = Date.parse('2026-12-11T10:00:00Z');
});

describe('the review level sweep', () => {
  test('changes nothing on a ready pull request with the right callout, and ignores pull requests of people', async () => {
    github.pulls = [pull(1), pull(2, { author: 'rikukissa', body: '' })];
    github.fileLists.set(1, [testFile]);

    await sweep()();

    assert.deepEqual(github.bodies, []);
    assert.deepEqual(github.posted, []);
    assert.deepEqual(github.statuses, [{ sha: 'sha-1', state: 'success', description: 'review:proof: ready to merge' }]);
  });

  test('raises a lower callout, and comments on the first changed line of each risky file', async () => {
    github.pulls = [pull(1, { body: body('review:proof') })];
    github.fileLists.set(1, [testFile, agentsFile]);

    await sweep()();

    assert.equal(github.bodies.length, 1);
    assert.match(github.bodies[0]!.body, /^> \[!IMPORTANT\]\n> Review level: marked\./);
    assert.deepEqual(
      github.posted.map(({ sha, path, line }) => `${sha} ${path}:${line}`),
      ['sha-1 packages/testland/AGENTS.md:22'],
    );
    assert.match(github.posted[0]!.body, /^<!-- factory-review-level -->\n\*\*Read this change\*\* \(review:marked, Context files for agents\)\./);
  });

  test('turns the old first line into a callout with the reason, and fails the status of review:full until a listed reviewer approves', async () => {
    github.pulls = [pull(1, { body: body(null, 'Review level: `review:marked`. A reason.') })];
    github.fileLists.set(1, [migrationFile]);

    await sweep()();

    assert.match(github.bodies[0]!.body, /^> \[!WARNING\]\n> Review level: full\. Read all the code\. Database migrations and schema\. A migration/);
    assert.doesNotMatch(github.bodies[0]!.body, /`review:marked`/);
    assert.equal(github.statuses[0]?.state, 'failure');
    assert.match(github.statuses[0]?.description ?? '', /waits for an approval/);
  });

  test('keeps a higher callout, and does not comment on a file that the agent commented on', async () => {
    github.pulls = [pull(1, { body: body('review:full') })];
    github.fileLists.set(1, [agentsFile]);
    github.lineComments.set(1, [{ path: 'packages/testland/AGENTS.md', user: APP }]);

    await sweep()();

    assert.deepEqual(github.bodies, []);
    assert.deepEqual(github.posted, []);
  });

  test('writes the callout and the comments only once', async () => {
    github.pulls = [pull(1, { body: body(null) })];
    github.fileLists.set(1, [agentsFile]);
    const run = sweep();

    await run();
    await run();
    time += 31 * 60_000;
    await run();

    assert.equal(github.bodies.length, 1);
    assert.equal(github.posted.length, 1);
  });

  test('does not read a pull request again until it changes, or for 30 minutes', async () => {
    github.pulls = [pull(1)];
    const run = sweep();

    await run();
    const callsAfterFirst = github.calls;
    await run();
    assert.equal(github.calls, callsAfterFirst + 1, 'only the list of pull requests');

    github.pulls[0]!.updatedAt = '2026-12-11T10:05:00Z';
    await run();
    assert.ok(github.calls > callsAfterFirst + 2, 'a change reads the pull request again');

    const callsAfterChange = github.calls;
    time += 31 * 60_000;
    await run();
    assert.ok(github.calls > callsAfterChange + 1, 'after 30 minutes it reads the pull request again');
  });

  test('without the permission for statuses, it still writes the callout, and tries the status again after an hour', async () => {
    github.canWriteStatus = false;
    github.pulls = [pull(1, { body: body(null) }), pull(2)];
    const run = sweep();

    await run();
    assert.equal(github.bodies.length, 1);
    assert.deepEqual(github.statuses, []);

    github.canWriteStatus = true;
    time += 10 * 60_000;
    await run();
    assert.deepEqual(github.statuses, [], 'it waits an hour before it tries again');

    time += 60 * 60_000;
    await run();
    assert.deepEqual(
      github.statuses.map(({ sha }) => sha),
      ['sha-1', 'sha-2'],
    );
  });
});

describe('statusOf', () => {
  test('keeps the description within the 140 characters of GitHub', () => {
    const status = statusOf({ level: 'review:full', reasons: [], failures: ['x'.repeat(300), 'second'], stated: null, risky: [] });

    assert.equal(status.state, 'failure');
    assert.ok(status.description.length <= 140, `${status.description.length} characters`);
    assert.match(status.description, /… \(and 1 more\)$/);
  });
});

describe('the skill opencrvs-pr-description', () => {
  const skill = readFileSync(join(import.meta.dirname, '..', 'factory-skills', 'opencrvs-pr-description', 'SKILL.md'), 'utf8');

  test('names each area of the risk map with its level, and the size limit', () => {
    for (const area of CORE_RISK_MAP.areas) assert.ok(skill.includes(`\`${area.level}\`, **${area.name}:**`), area.name);
    assert.ok(skill.includes(`more than ${CORE_RISK_MAP.sizeLimit} changed lines`));
  });

  test('shows the callout of each level as the worker writes it', () => {
    assert.ok(skill.includes(renderCallout('review:proof', '')), 'proof');
    assert.ok(skill.includes(renderCallout('review:marked', '')), 'marked');
    assert.ok(skill.includes(renderCallout('review:full', '<the reason in one line>')), 'full');
  });

  test('has the required sections in its template, in order', () => {
    const headings = [...skill.matchAll(/^## (.+)$/gm)].map(([, heading]) => heading!.trim()).filter(heading => REQUIRED_SECTIONS.includes(heading));
    assert.deepEqual(headings, REQUIRED_SECTIONS);
  });
});
