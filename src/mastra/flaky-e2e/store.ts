import pg from 'pg';

import type { RetryAttempt } from './retries.ts';

/** One attempt of a workflow run that the input read. */
export interface StoredRun {
  /** `owner/repo`. */
  repository: string;
  runId: number;
  runAttempt: number;
  workflow: string;
  event: string;
  /** The branch of opencrvs-core that the run tested, when it is known. */
  branch: string | null;
  /** The commit or image tag of opencrvs-core that the run tested, when it is known. */
  headSha: string | null;
  prNumber: number | null;
  conclusion: string | null;
  /** The run tested develop or a release branch, not a pull request. */
  mainline: boolean;
  url: string;
  createdAt: Date;
  /** The retries-shard-* artifacts that the input read. */
  artifacts: number;
}

/** One test of one run that needed more than one attempt. */
export interface StoredAttempt {
  repository: string;
  runId: number;
  runAttempt: number;
  shard: number | null;
  file: string;
  line: number | null;
  title: string;
  fingerprint: string;
  outcome: string;
  attempts: RetryAttempt[];
  firstError: string;
  retryCostMs: number;
  mainline: boolean;
  branch: string | null;
  headSha: string | null;
  prNumber: number | null;
  runUrl: string;
  /** The HTML report artifact of the shard. It has the trace of the first retry. */
  reportUrl: string | null;
  runCreatedAt: Date;
}

/** What the input reported to fileFinding for a test, so that it reports only new runs. */
export interface StoredReport {
  fingerprint: string;
  dryRun: boolean;
  /** The newest run with a flaky result that the report had. */
  lastRunAt: Date;
  action: string;
  issueNumber: number | null;
}

/** A check of an issue some days after its fix merged. */
export interface StoredCheck {
  issueNumber: number;
  fixPr: number;
  dryRun: boolean;
  /** `fixed` or `still-flaky`. */
  result: string;
}

/**
 * The history of the E2E runs. GitHub deletes the retries artifacts after 7
 * days, so the input keeps its own copy.
 */
export interface E2EHistoryStore {
  /** The attempts of these runs that the input read already. */
  readAttempts(repository: string, runIds: readonly number[]): Promise<Array<{ runId: number; runAttempt: number }>>;
  /** Writes the run and its tests. A second write of the same run adds nothing. Returns the tests that it added. */
  saveRun(run: StoredRun, attempts: readonly StoredAttempt[]): Promise<number>;
  runsSince(since: Date): Promise<StoredRun[]>;
  attemptsSince(since: Date): Promise<StoredAttempt[]>;
  /** Every attempt of these tests that the input ever read. */
  attemptsOf(fingerprints: readonly string[]): Promise<StoredAttempt[]>;
  /** The time of the oldest run that the input read. */
  firstRunAt(): Promise<Date | null>;
  lastReports(fingerprints: readonly string[], dryRun: boolean): Promise<Map<string, StoredReport>>;
  saveReport(report: StoredReport): Promise<void>;
  checks(dryRun: boolean): Promise<StoredCheck[]>;
  saveCheck(check: StoredCheck): Promise<void>;
}

/** When an input last ran. The daily worker reads it. */
export interface ScheduleState {
  /** The UTC day of the last successful run, such as `2026-12-16`. */
  lastSuccessDay: string | null;
  /** The UTC day of `attempts`. */
  attemptsDay: string | null;
  /** The runs that started on `attemptsDay`. */
  attempts: number;
  lastAttemptAt: Date | null;
}

export interface InputScheduleStore {
  schedule(input: string): Promise<ScheduleState>;
  /**
   * Records the start of a run on `day`, only when the state is still
   * `seen`. Returns false when another process changed it first.
   */
  claimAttempt(input: string, day: string, seen: ScheduleState): Promise<boolean>;
  markSuccess(input: string, day: string, result: unknown): Promise<void>;
}

const RUNS = 'opencrvs_e2e_runs';
const ATTEMPTS = 'opencrvs_e2e_test_attempts';
const REPORTS = 'opencrvs_flaky_e2e_reports';
const CHECKS = 'opencrvs_flaky_e2e_checks';
const SCHEDULE = 'opencrvs_input_schedule';

/** Like the findings tables, the names start with `opencrvs_`, so that they do not collide with the tables of Mastra. */
const MIGRATION = `
  CREATE TABLE IF NOT EXISTS ${RUNS} (
    repository text NOT NULL,
    run_id bigint NOT NULL,
    run_attempt integer NOT NULL,
    workflow text NOT NULL,
    event text NOT NULL,
    branch text,
    head_sha text,
    pr_number integer,
    conclusion text,
    mainline boolean NOT NULL,
    url text NOT NULL,
    created_at timestamptz NOT NULL,
    artifacts integer NOT NULL,
    read_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (repository, run_id, run_attempt)
  );
  CREATE INDEX IF NOT EXISTS ${RUNS}_created_at ON ${RUNS} (created_at);
  CREATE TABLE IF NOT EXISTS ${ATTEMPTS} (
    id bigserial PRIMARY KEY,
    repository text NOT NULL,
    run_id bigint NOT NULL,
    run_attempt integer NOT NULL,
    shard integer,
    file text NOT NULL,
    line integer,
    title text NOT NULL,
    fingerprint text NOT NULL,
    outcome text NOT NULL,
    attempts jsonb NOT NULL,
    first_error text NOT NULL,
    retry_cost_ms integer NOT NULL,
    mainline boolean NOT NULL,
    branch text,
    head_sha text,
    pr_number integer,
    run_url text NOT NULL,
    report_url text,
    run_created_at timestamptz NOT NULL,
    UNIQUE (repository, run_id, run_attempt, file, title)
  );
  CREATE INDEX IF NOT EXISTS ${ATTEMPTS}_run_created_at ON ${ATTEMPTS} (run_created_at);
  CREATE INDEX IF NOT EXISTS ${ATTEMPTS}_fingerprint ON ${ATTEMPTS} (fingerprint);
  CREATE TABLE IF NOT EXISTS ${REPORTS} (
    fingerprint text NOT NULL,
    dry_run boolean NOT NULL,
    last_run_at timestamptz NOT NULL,
    action text NOT NULL,
    issue_number integer,
    reported_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (fingerprint, dry_run)
  );
  CREATE TABLE IF NOT EXISTS ${CHECKS} (
    issue_number integer NOT NULL,
    fix_pr integer NOT NULL,
    dry_run boolean NOT NULL,
    result text NOT NULL,
    checked_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (issue_number, fix_pr, dry_run)
  );
  CREATE TABLE IF NOT EXISTS ${SCHEDULE} (
    input text PRIMARY KEY,
    last_success_day text,
    attempts_day text,
    attempts integer NOT NULL DEFAULT 0,
    last_attempt_at timestamptz,
    last_result jsonb
  );
`;

interface RunRow {
  repository: string;
  run_id: string;
  run_attempt: number;
  workflow: string;
  event: string;
  branch: string | null;
  head_sha: string | null;
  pr_number: number | null;
  conclusion: string | null;
  mainline: boolean;
  url: string;
  created_at: Date;
  artifacts: number;
}

interface AttemptRow {
  repository: string;
  run_id: string;
  run_attempt: number;
  shard: number | null;
  file: string;
  line: number | null;
  title: string;
  fingerprint: string;
  outcome: string;
  attempts: RetryAttempt[];
  first_error: string;
  retry_cost_ms: number;
  mainline: boolean;
  branch: string | null;
  head_sha: string | null;
  pr_number: number | null;
  run_url: string;
  report_url: string | null;
  run_created_at: Date;
}

/** The history of the flaky-e2e input and the schedule of the inputs, in the factory database. */
export class PgFlakyE2EStore implements E2EHistoryStore, InputScheduleStore {
  readonly #pool: pg.Pool;

  constructor(options: { connectionString: string } | { pool: pg.Pool }) {
    // The input runs once a day, so two connections are enough.
    this.#pool = 'pool' in options ? options.pool : new pg.Pool({ connectionString: options.connectionString, max: 2 });
  }

  /** Creates the tables when they do not exist. Run it once at startup. */
  async migrate(): Promise<void> {
    await this.#pool.query(MIGRATION);
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  async readAttempts(repository: string, runIds: readonly number[]): Promise<Array<{ runId: number; runAttempt: number }>> {
    if (runIds.length === 0) return [];
    const { rows } = await this.#pool.query<{ run_id: string; run_attempt: number }>(
      `SELECT run_id, run_attempt FROM ${RUNS} WHERE repository = $1 AND run_id = ANY($2::bigint[])`,
      [repository, runIds],
    );
    return rows.map(row => ({ runId: Number(row.run_id), runAttempt: row.run_attempt }));
  }

  async saveRun(run: StoredRun, attempts: readonly StoredAttempt[]): Promise<number> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      let added = 0;
      for (const attempt of attempts) {
        const result = await client.query(
          `INSERT INTO ${ATTEMPTS} (repository, run_id, run_attempt, shard, file, line, title, fingerprint, outcome, attempts, first_error,
                                    retry_cost_ms, mainline, branch, head_sha, pr_number, run_url, report_url, run_created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
           ON CONFLICT (repository, run_id, run_attempt, file, title) DO NOTHING`,
          [
            attempt.repository,
            attempt.runId,
            attempt.runAttempt,
            attempt.shard,
            attempt.file,
            attempt.line,
            attempt.title,
            attempt.fingerprint,
            attempt.outcome,
            JSON.stringify(attempt.attempts),
            attempt.firstError,
            Math.round(attempt.retryCostMs),
            attempt.mainline,
            attempt.branch,
            attempt.headSha,
            attempt.prNumber,
            attempt.runUrl,
            attempt.reportUrl,
            attempt.runCreatedAt,
          ],
        );
        added += result.rowCount ?? 0;
      }
      // The run last, so that a run is read only when all its tests are in the table.
      await client.query(
        `INSERT INTO ${RUNS} (repository, run_id, run_attempt, workflow, event, branch, head_sha, pr_number, conclusion, mainline, url, created_at, artifacts)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (repository, run_id, run_attempt) DO NOTHING`,
        [
          run.repository,
          run.runId,
          run.runAttempt,
          run.workflow,
          run.event,
          run.branch,
          run.headSha,
          run.prNumber,
          run.conclusion,
          run.mainline,
          run.url,
          run.createdAt,
          run.artifacts,
        ],
      );
      await client.query('COMMIT');
      return added;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async runsSince(since: Date): Promise<StoredRun[]> {
    const { rows } = await this.#pool.query<RunRow>(`SELECT * FROM ${RUNS} WHERE created_at >= $1 ORDER BY created_at`, [since]);
    return rows.map(toRun);
  }

  async attemptsSince(since: Date): Promise<StoredAttempt[]> {
    const { rows } = await this.#pool.query<AttemptRow>(`SELECT * FROM ${ATTEMPTS} WHERE run_created_at >= $1 ORDER BY run_created_at`, [since]);
    return rows.map(toAttempt);
  }

  async attemptsOf(fingerprints: readonly string[]): Promise<StoredAttempt[]> {
    if (fingerprints.length === 0) return [];
    const { rows } = await this.#pool.query<AttemptRow>(`SELECT * FROM ${ATTEMPTS} WHERE fingerprint = ANY($1::text[]) ORDER BY run_created_at`, [fingerprints]);
    return rows.map(toAttempt);
  }

  async firstRunAt(): Promise<Date | null> {
    const { rows } = await this.#pool.query<{ first: Date | null }>(`SELECT min(created_at) AS first FROM ${RUNS}`);
    return rows[0]?.first ?? null;
  }

  async lastReports(fingerprints: readonly string[], dryRun: boolean): Promise<Map<string, StoredReport>> {
    if (fingerprints.length === 0) return new Map();
    const { rows } = await this.#pool.query<{ fingerprint: string; dry_run: boolean; last_run_at: Date; action: string; issue_number: number | null }>(
      `SELECT fingerprint, dry_run, last_run_at, action, issue_number FROM ${REPORTS} WHERE dry_run = $1 AND fingerprint = ANY($2::text[])`,
      [dryRun, fingerprints],
    );
    return new Map(
      rows.map(row => [row.fingerprint, { fingerprint: row.fingerprint, dryRun: row.dry_run, lastRunAt: row.last_run_at, action: row.action, issueNumber: row.issue_number }]),
    );
  }

  async saveReport(report: StoredReport): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${REPORTS} (fingerprint, dry_run, last_run_at, action, issue_number) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (fingerprint, dry_run) DO UPDATE
         SET last_run_at = excluded.last_run_at, action = excluded.action, issue_number = excluded.issue_number, reported_at = now()`,
      [report.fingerprint, report.dryRun, report.lastRunAt, report.action, report.issueNumber],
    );
  }

  async checks(dryRun: boolean): Promise<StoredCheck[]> {
    const { rows } = await this.#pool.query<{ issue_number: number; fix_pr: number; dry_run: boolean; result: string }>(
      `SELECT issue_number, fix_pr, dry_run, result FROM ${CHECKS} WHERE dry_run = $1`,
      [dryRun],
    );
    return rows.map(row => ({ issueNumber: row.issue_number, fixPr: row.fix_pr, dryRun: row.dry_run, result: row.result }));
  }

  async saveCheck(check: StoredCheck): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${CHECKS} (issue_number, fix_pr, dry_run, result) VALUES ($1, $2, $3, $4) ON CONFLICT (issue_number, fix_pr, dry_run) DO NOTHING`,
      [check.issueNumber, check.fixPr, check.dryRun, check.result],
    );
  }

  async schedule(input: string): Promise<ScheduleState> {
    const { rows } = await this.#pool.query<{ last_success_day: string | null; attempts_day: string | null; attempts: number; last_attempt_at: Date | null }>(
      `SELECT last_success_day, attempts_day, attempts, last_attempt_at FROM ${SCHEDULE} WHERE input = $1`,
      [input],
    );
    const row = rows[0];
    return {
      lastSuccessDay: row?.last_success_day ?? null,
      attemptsDay: row?.attempts_day ?? null,
      attempts: row?.attempts ?? 0,
      lastAttemptAt: row?.last_attempt_at ?? null,
    };
  }

  async claimAttempt(input: string, day: string, seen: ScheduleState): Promise<boolean> {
    await this.#pool.query(`INSERT INTO ${SCHEDULE} (input) VALUES ($1) ON CONFLICT (input) DO NOTHING`, [input]);
    const result = await this.#pool.query(
      `UPDATE ${SCHEDULE}
          SET attempts = CASE WHEN attempts_day = $2 THEN attempts + 1 ELSE 1 END,
              attempts_day = $2,
              last_attempt_at = now()
        WHERE input = $1
          AND last_success_day IS NOT DISTINCT FROM $3
          AND attempts_day IS NOT DISTINCT FROM $4
          AND attempts = $5`,
      [input, day, seen.lastSuccessDay, seen.attemptsDay, seen.attempts],
    );
    return result.rowCount === 1;
  }

  async markSuccess(input: string, day: string, result: unknown): Promise<void> {
    await this.#pool.query(`UPDATE ${SCHEDULE} SET last_success_day = $2, last_result = $3 WHERE input = $1`, [input, day, JSON.stringify(result ?? null)]);
  }
}

function toRun(row: RunRow): StoredRun {
  return {
    repository: row.repository,
    // bigint comes back as a string. Run ids are far below 2^53.
    runId: Number(row.run_id),
    runAttempt: row.run_attempt,
    workflow: row.workflow,
    event: row.event,
    branch: row.branch,
    headSha: row.head_sha,
    prNumber: row.pr_number,
    conclusion: row.conclusion,
    mainline: row.mainline,
    url: row.url,
    createdAt: row.created_at,
    artifacts: row.artifacts,
  };
}

function toAttempt(row: AttemptRow): StoredAttempt {
  return {
    repository: row.repository,
    runId: Number(row.run_id),
    runAttempt: row.run_attempt,
    shard: row.shard,
    file: row.file,
    line: row.line,
    title: row.title,
    fingerprint: row.fingerprint,
    outcome: row.outcome,
    attempts: row.attempts,
    firstError: row.first_error,
    retryCostMs: row.retry_cost_ms,
    mainline: row.mainline,
    branch: row.branch,
    headSha: row.head_sha,
    prNumber: row.pr_number,
    runUrl: row.run_url,
    reportUrl: row.report_url,
    runCreatedAt: row.run_created_at,
  };
}
