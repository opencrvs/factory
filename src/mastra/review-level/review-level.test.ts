import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, test } from 'node:test';

import type { ChangedFile, Review } from './decide.ts';
import { createReviewLevelSweep, statusOf, type OpenPullRequest, type ReviewLevelGithub } from './review-level.ts';
import { CORE_RISK_MAP, REQUIRED_SECTIONS } from './risk-map.ts';

const APP = 'opencrvs-factory[bot]';
const WORKFLOW = 'env:\n  REVIEWERS: rikukissa naftis\n';

function body(level: string, extra: Record<string, string> = {}): string {
  return [
    `Review level: \`${level}\`. The reason.`,
    ...REQUIRED_SECTIONS.flatMap(heading => ['', `## ${heading}`, '', extra[heading] ?? `Text for ${heading}.`]),
  ].join('\n');
}

class FakeGithub implements ReviewLevelGithub {
  pulls: OpenPullRequest[] = [];
  fileLists = new Map<number, ChangedFile[]>();
  reviewLists = new Map<number, Review[]>();
  statuses: Array<{ sha: string; state: string; description: string }> = [];
  labelChanges: string[] = [];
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
  async addLabel(number: number, label: string) {
    this.labelChanges.push(`#${number} +${label}`);
    this.pulls.find(pull => pull.number === number)?.labels.push(label);
  }
  async removeLabel(number: number, label: string) {
    this.labelChanges.push(`#${number} -${label}`);
    const pull = this.pulls.find(candidate => candidate.number === number);
    if (pull) pull.labels = pull.labels.filter(name => name !== label);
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
  test('sets the label and a passing status on a ready pull request, and ignores pull requests of people', async () => {
    github.pulls = [pull(1, { body: body('review:proof') }), pull(2, { author: 'rikukissa', body: '' })];
    github.fileLists.set(1, [{ filename: 'packages/client/src/a.test.ts', additions: 5, deletions: 0 }]);

    await sweep()();

    assert.deepEqual(github.labelChanges, ['#1 +review:proof']);
    assert.deepEqual(github.statuses, [{ sha: 'sha-1', state: 'success', description: 'review:proof: ready to merge' }]);
  });

  test('changes the label when the level changes, and fails the status while an approval is missing', async () => {
    github.pulls = [pull(1, { labels: ['review:proof'], body: body('review:full') })];
    github.fileLists.set(1, [{ filename: 'packages/migration/src/x.ts', additions: 5, deletions: 0 }]);

    await sweep()();

    assert.deepEqual(github.labelChanges, ['#1 -review:proof', '#1 +review:full']);
    assert.equal(github.statuses[0]?.state, 'failure');
    assert.match(github.statuses[0]?.description ?? '', /^review:full: review:full waits for an approval/);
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

  test('without the permission for statuses, it sets only the labels, and tries the status again after an hour', async () => {
    github.canWriteStatus = false;
    github.pulls = [pull(1), pull(2)];
    const run = sweep();

    await run();
    assert.deepEqual(github.labelChanges, ['#1 +review:proof', '#2 +review:proof']);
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
    const status = statusOf({ level: 'review:full', reasons: [], failures: ['x'.repeat(300), 'second'] });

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

  test('has the required sections in its template, in order', () => {
    const headings = [...skill.matchAll(/^## (.+)$/gm)].map(([, heading]) => heading!.trim()).filter(heading => REQUIRED_SECTIONS.includes(heading));
    assert.deepEqual(headings, REQUIRED_SECTIONS);
  });
});
