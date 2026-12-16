import pg from 'pg';

import type { FindingKind } from './finding.ts';

/** What fileFinding did, or would do in a dry run. */
export type FilingAction = 'created' | 'commented' | 'regression' | 'limited';

export type IssueState = 'open' | 'closed';

/** The row of one fingerprint, as fileFinding reads it. */
export interface StoredFinding {
  fingerprint: string;
  source: string;
  kind: FindingKind;
  /** Null when no issue was filed yet, for example in a dry run. */
  issueNumber: number | null;
  issueUrl: string | null;
  issueState: IssueState | null;
  firstSeen: Date;
  lastSeen: Date;
  /** How many times an input gave this fingerprint before this call. */
  seenCount: number;
}

/** What fileFinding writes at the end of a call. */
export interface FilingRecord {
  action: FilingAction;
  dryRun: boolean;
  /** The issue after the call. Not set when the issue does not change, for example in a dry run. */
  issue?: { number: number; url: string; state: IssueState };
}

/** The fingerprint while a call holds it. */
export interface ClaimedFinding {
  row: StoredFinding;
  /**
   * The issues that fileFinding filed for the source since `since`, or would
   * have filed in a dry run. It counts `created` and `regression`. Until the
   * call ends, other calls for the same source wait here, so that two calls
   * cannot both pass the daily limit.
   */
  newIssuesSince(since: Date, dryRun: boolean): Promise<number>;
  /** Writes the result of the call. */
  record(record: FilingRecord): Promise<void>;
}

/** The findings table. PgFindingStore keeps it in the factory database. */
export interface FindingStore {
  /**
   * Claims the fingerprint and runs `work` while it holds it. Calls for the
   * same fingerprint run one after the other, so that two inputs that run at
   * the same time cannot file two issues for the same problem. When `work`
   * fails, nothing is written.
   */
  claim<T>(key: { fingerprint: string; source: string; kind: FindingKind }, work: (claimed: ClaimedFinding) => Promise<T>): Promise<T>;
}

const FINDINGS_TABLE = 'opencrvs_findings';
const ACTIONS_TABLE = 'opencrvs_finding_actions';

/**
 * The storage of Mastra Factory keeps only key-value settings for an
 * integration, so the findings have their own tables in the same database.
 * The table names start with `opencrvs_`, so that they do not collide with
 * the tables of Mastra.
 */
const MIGRATION = `
  CREATE TABLE IF NOT EXISTS ${FINDINGS_TABLE} (
    fingerprint text PRIMARY KEY,
    source text NOT NULL,
    kind text NOT NULL,
    issue_number integer,
    issue_url text,
    issue_state text,
    first_seen timestamptz NOT NULL DEFAULT now(),
    last_seen timestamptz NOT NULL DEFAULT now(),
    seen_count integer NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS ${ACTIONS_TABLE} (
    id bigserial PRIMARY KEY,
    fingerprint text NOT NULL REFERENCES ${FINDINGS_TABLE} (fingerprint),
    source text NOT NULL,
    action text NOT NULL,
    dry_run boolean NOT NULL,
    issue_number integer,
    at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS ${ACTIONS_TABLE}_source_at ON ${ACTIONS_TABLE} (source, at);
`;

interface FindingRow {
  fingerprint: string;
  source: string;
  kind: FindingKind;
  issue_number: number | null;
  issue_url: string | null;
  issue_state: IssueState | null;
  first_seen: Date;
  last_seen: Date;
  seen_count: number;
}

/** The findings table in PostgreSQL. */
export class PgFindingStore implements FindingStore {
  readonly #pool: pg.Pool;

  constructor(options: { connectionString: string } | { pool: pg.Pool }) {
    // fileFinding runs a few times a day, so two connections are enough.
    this.#pool = 'pool' in options ? options.pool : new pg.Pool({ connectionString: options.connectionString, max: 2 });
  }

  /** Creates the tables when they do not exist. Run it once at startup. */
  async migrate(): Promise<void> {
    await this.#pool.query(MIGRATION);
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  /** The input that filed each of these issues of the findings repository, by issue number. */
  async sourcesOfIssues(issueNumbers: readonly number[]): Promise<Map<number, string>> {
    if (issueNumbers.length === 0) return new Map();
    const { rows } = await this.#pool.query<{ issue_number: number; source: string }>(
      `SELECT issue_number, source FROM ${FINDINGS_TABLE} WHERE issue_number = ANY($1::int[])`,
      [issueNumbers],
    );
    return new Map(rows.map(row => [row.issue_number, row.source]));
  }

  /** The issues that fileFinding filed for the source, with their fingerprints. */
  async filedIssues(source: string): Promise<Array<{ fingerprint: string; issueNumber: number }>> {
    const { rows } = await this.#pool.query<{ fingerprint: string; issue_number: number }>(
      `SELECT fingerprint, issue_number FROM ${FINDINGS_TABLE} WHERE source = $1 AND issue_number IS NOT NULL ORDER BY issue_number`,
      [source],
    );
    return rows.map(row => ({ fingerprint: row.fingerprint, issueNumber: row.issue_number }));
  }

  async claim<T>(key: { fingerprint: string; source: string; kind: FindingKind }, work: (claimed: ClaimedFinding) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      // The primary key makes a second insert of the same fingerprint wait
      // until this transaction ends. FOR UPDATE then holds the row until the end.
      await client.query(`INSERT INTO ${FINDINGS_TABLE} (fingerprint, source, kind) VALUES ($1, $2, $3) ON CONFLICT (fingerprint) DO NOTHING`, [
        key.fingerprint,
        key.source,
        key.kind,
      ]);
      const { rows } = await client.query<FindingRow>(`SELECT * FROM ${FINDINGS_TABLE} WHERE fingerprint = $1 FOR UPDATE`, [key.fingerprint]);
      const row = rows[0];
      if (!row) throw new Error(`The findings table has no row for the fingerprint "${key.fingerprint}".`);

      const result = await work({
        row: toStoredFinding(row),
        newIssuesSince: async (since, dryRun) => {
          // Holds the source until the transaction ends.
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${FINDINGS_TABLE}:${key.source}`]);
          const counted = await client.query<{ count: string }>(
            `SELECT count(*) FROM ${ACTIONS_TABLE} WHERE source = $1 AND dry_run = $2 AND action IN ('created', 'regression') AND at >= $3`,
            [key.source, dryRun, since],
          );
          return Number(counted.rows[0]?.count ?? 0);
        },
        record: async record => {
          await client.query(
            `UPDATE ${FINDINGS_TABLE}
                SET last_seen = now(),
                    seen_count = seen_count + 1,
                    issue_number = COALESCE($2, issue_number),
                    issue_url = COALESCE($3, issue_url),
                    issue_state = COALESCE($4, issue_state)
              WHERE fingerprint = $1`,
            [key.fingerprint, record.issue?.number ?? null, record.issue?.url ?? null, record.issue?.state ?? null],
          );
          await client.query(`INSERT INTO ${ACTIONS_TABLE} (fingerprint, source, action, dry_run, issue_number) VALUES ($1, $2, $3, $4, $5)`, [
            key.fingerprint,
            key.source,
            record.action,
            record.dryRun,
            record.issue?.number ?? row.issue_number,
          ]);
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

function toStoredFinding(row: FindingRow): StoredFinding {
  return {
    fingerprint: row.fingerprint,
    source: row.source,
    kind: row.kind,
    issueNumber: row.issue_number,
    issueUrl: row.issue_url,
    issueState: row.issue_state,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    seenCount: row.seen_count,
  };
}
