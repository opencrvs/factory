import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

import type { E2ESource, FlakyE2EGithub, GithubRun, IssueStatus, RunArtifact } from './github.ts';
import type { E2EHistoryStore, InputScheduleStore, ScheduleState, StoredAttempt, StoredCheck, StoredReport, StoredRun } from './store.ts';

/** Real retries.json files and a real artifact from the E2E runs of opencrvs-core. */
export function fixture(name: string): Buffer {
  return readFileSync(join(import.meta.dirname, 'fixtures', name));
}

/** A zip archive with the files stored without compression, like a small GitHub artifact. */
export function makeZip(files: Record<string, string | Buffer>): Uint8Array {
  const locals: Buffer[] = [];
  const entries: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    entries.push(entry, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

/** A test record for retries.json. */
export function retryRecord(overrides: { file?: string; title?: string; outcome?: 'flaky' | 'unexpected'; error?: string; costMs?: number } = {}) {
  const outcome = overrides.outcome ?? 'flaky';
  const error = overrides.error ?? 'Error: expect(locator).toBeVisible() failed';
  const costMs = overrides.costMs ?? 30_000;
  return {
    file: overrides.file ?? 'packages/testland/e2e/testcases/birth/declaration.spec.ts',
    line: 42,
    title: overrides.title ?? 'Birth › declaration is sent for approval',
    outcome,
    attempts:
      outcome === 'flaky'
        ? [
            { status: 'failed', durationMs: costMs, error },
            { status: 'passed', durationMs: 20_000, error: '' },
          ]
        : [
            { status: 'failed', durationMs: costMs / 3, error },
            { status: 'failed', durationMs: costMs / 3, error },
            { status: 'failed', durationMs: costMs / 3, error },
            { status: 'failed', durationMs: 20_000, error },
          ],
    retryCostMs: costMs,
    firstError: error,
  };
}

interface FakeRun extends GithubRun {
  source: string;
  artifacts: Array<RunArtifact & { content?: Uint8Array }>;
}

/** GitHub with E2E runs and issues in memory. It records each change. */
export class FakeE2EGithub implements FlakyE2EGithub {
  readonly runs: FakeRun[] = [];
  readonly issues = new Map<number, IssueStatus>();
  readonly comments: Array<{ issueNumber: number; body: string }> = [];
  readonly stateChanges: Array<{ issueNumber: number; state: 'open' | 'closed' }> = [];
  downloads = 0;
  /** The repositories that the app cannot read, such as `opencrvs/opencrvs-testland-infrastructure`. */
  readonly forbidden = new Set<string>();
  #nextArtifact = 1000;

  /** Adds a completed run with one retries artifact for each shard, and an HTML report for each shard. */
  addRun(
    source: E2ESource,
    run: Partial<GithubRun> & { id: number; createdAt: Date },
    shards: Array<{ shard: number; attempt?: number; tests?: unknown[]; raw?: Uint8Array }>,
  ): FakeRun {
    const fake: FakeRun = {
      source: `${source.owner}/${source.repo}/${source.workflow}`,
      attempt: 1,
      event: 'pull_request',
      branch: 'feature',
      headSha: 'abc123',
      pullRequests: [],
      conclusion: 'success',
      url: `https://github.com/${source.owner}/${source.repo}/actions/runs/${run.id}`,
      title: 'E2E',
      artifacts: [],
      ...run,
    };
    for (const { shard, attempt = 1, tests = [], raw } of shards) {
      fake.artifacts.push({
        id: this.#nextArtifact++,
        name: `retries-shard-${shard}-attempt-${attempt}`,
        expired: false,
        content: raw ?? makeZip({ 'retries.json': JSON.stringify({ schemaVersion: 1, tests }) }),
      });
      fake.artifacts.push({ id: this.#nextArtifact++, name: `playwright-report-shard-${shard}-${run.id}-${attempt}`, expired: false });
    }
    this.runs.push(fake);
    return fake;
  }

  get writes(): number {
    return this.comments.length + this.stateChanges.length;
  }

  async listRuns(source: E2ESource, since: Date): Promise<GithubRun[]> {
    if (this.forbidden.has(`${source.owner}/${source.repo}`)) throw Object.assign(new Error('Not Found'), { status: 404 });
    const key = `${source.owner}/${source.repo}/${source.workflow}`;
    return this.runs.filter(run => run.source === key && run.createdAt >= since).map(({ source: _source, artifacts: _artifacts, ...run }) => run);
  }

  async listArtifacts(_source: E2ESource, runId: number): Promise<RunArtifact[]> {
    return (this.runs.find(run => run.id === runId)?.artifacts ?? []).map(({ id, name, expired }) => ({ id, name, expired }));
  }

  async downloadArtifact(_source: E2ESource, artifactId: number): Promise<Uint8Array> {
    this.downloads++;
    const artifact = this.runs.flatMap(run => run.artifacts).find(candidate => candidate.id === artifactId);
    if (!artifact?.content) throw new Error(`The artifact ${artifactId} has no content.`);
    return artifact.content;
  }

  async issue(number: number): Promise<IssueStatus | null> {
    return this.issues.get(number) ?? null;
  }

  async comment(issueNumber: number, body: string): Promise<{ url: string }> {
    this.comments.push({ issueNumber, body });
    return { url: `https://github.com/opencrvs/opencrvs-core/issues/${issueNumber}#issuecomment-${this.comments.length}` };
  }

  async setIssueState(issueNumber: number, state: 'open' | 'closed'): Promise<void> {
    this.stateChanges.push({ issueNumber, state });
    const issue = this.issues.get(issueNumber);
    if (issue) Object.assign(issue, { state, closedAt: state === 'closed' ? new Date() : null });
  }
}

/** The history and the schedule in memory, with the same rules as PgFlakyE2EStore. */
export class MemoryFlakyE2EStore implements E2EHistoryStore, InputScheduleStore {
  readonly runs: StoredRun[] = [];
  readonly attempts: StoredAttempt[] = [];
  readonly reports = new Map<string, StoredReport>();
  readonly checkRows: StoredCheck[] = [];
  readonly schedules = new Map<string, ScheduleState & { lastResult?: unknown }>();
  readonly #now: () => Date;

  /** `now` is the clock of the database. */
  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  async readAttempts(repository: string, runIds: readonly number[]) {
    return this.runs.filter(run => run.repository === repository && runIds.includes(run.runId)).map(({ runId, runAttempt }) => ({ runId, runAttempt }));
  }

  async saveRun(run: StoredRun, attempts: readonly StoredAttempt[]): Promise<number> {
    let added = 0;
    for (const attempt of attempts) {
      const exists = this.attempts.some(
        row => row.repository === attempt.repository && row.runId === attempt.runId && row.runAttempt === attempt.runAttempt && row.file === attempt.file && row.title === attempt.title,
      );
      if (exists) continue;
      this.attempts.push({ ...attempt });
      added++;
    }
    if (!this.runs.some(row => row.repository === run.repository && row.runId === run.runId && row.runAttempt === run.runAttempt)) this.runs.push({ ...run });
    return added;
  }

  async runsSince(since: Date) {
    return this.runs.filter(run => run.createdAt >= since);
  }

  async attemptsSince(since: Date) {
    return this.attempts.filter(attempt => attempt.runCreatedAt >= since);
  }

  async attemptsOf(fingerprints: readonly string[]) {
    return this.attempts.filter(attempt => fingerprints.includes(attempt.fingerprint));
  }

  async firstRunAt() {
    return this.runs.reduce<Date | null>((first, run) => (!first || run.createdAt < first ? run.createdAt : first), null);
  }

  async lastReports(fingerprints: readonly string[], dryRun: boolean) {
    return new Map([...this.reports].filter(([key, report]) => report.dryRun === dryRun && fingerprints.includes(key.slice(0, key.lastIndexOf('#')))).map(([, report]) => [report.fingerprint, report]));
  }

  async saveReport(report: StoredReport) {
    this.reports.set(`${report.fingerprint}#${report.dryRun}`, { ...report });
  }

  async checks(dryRun: boolean) {
    return this.checkRows.filter(check => check.dryRun === dryRun);
  }

  async saveCheck(check: StoredCheck) {
    if (!this.checkRows.some(row => row.issueNumber === check.issueNumber && row.fixPr === check.fixPr && row.dryRun === check.dryRun)) this.checkRows.push({ ...check });
  }

  async schedule(input: string): Promise<ScheduleState> {
    const { lastSuccessDay = null, attemptsDay = null, attempts = 0, lastAttemptAt = null } = this.schedules.get(input) ?? {};
    return { lastSuccessDay, attemptsDay, attempts, lastAttemptAt };
  }

  async claimAttempt(input: string, day: string, seen: ScheduleState): Promise<boolean> {
    const now = await this.schedule(input);
    if (now.lastSuccessDay !== seen.lastSuccessDay || now.attemptsDay !== seen.attemptsDay || now.attempts !== seen.attempts) return false;
    this.schedules.set(input, { ...now, attemptsDay: day, attempts: now.attemptsDay === day ? now.attempts + 1 : 1, lastAttemptAt: this.#now() });
    return true;
  }

  async markSuccess(input: string, day: string, result: unknown): Promise<void> {
    this.schedules.set(input, { ...(await this.schedule(input)), lastSuccessDay: day, lastResult: result });
  }
}
