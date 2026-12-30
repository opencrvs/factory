import pg from 'pg';

export const VERDICTS = ['merge-now', 'merge-later', 'close', 'needs-person'] as const;
export type Verdict = (typeof VERDICTS)[number];

/** The prescreen of one pull request. `verdict` is null until the agent gives it. */
export interface Prescreen {
  /** The commit that the agent got the facts of. The verdict is only about this commit. */
  headSha: string;
  verdict: Verdict | null;
  /** Text of the agent. It can repeat text from outside, so escape it before you post it. */
  reason: string | null;
  verdictAt: Date | null;
  /** When the worker asked in Slack to merge this commit. */
  mergeAskedAt: Date | null;
}

export interface PrescreenStore {
  /** Starts a prescreen of a commit. It removes the earlier verdict. */
  start(pullRequest: number, headSha: string): Promise<void>;
  find(pullRequest: number): Promise<Prescreen | null>;
  /** Saves the verdict only when the prescreen is still about `headSha`. Returns false when it is not. */
  saveVerdict(pullRequest: number, headSha: string, verdict: Verdict, reason: string): Promise<boolean>;
  /** Records that the worker asked to merge `headSha`, so that it asks only once. */
  markMergeAsked(pullRequest: number, headSha: string): Promise<void>;
}

const TABLE = 'opencrvs_renovate_prescreens';

const MIGRATION = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    pull_request integer PRIMARY KEY,
    head_sha text NOT NULL,
    started_at timestamptz NOT NULL DEFAULT now(),
    verdict text,
    reason text,
    verdict_at timestamptz,
    merge_asked_at timestamptz
  );
`;

/** The prescreens in the factory database, so that a worker can read a verdict after a restart. */
export class PgPrescreenStore implements PrescreenStore {
  readonly #pool: pg.Pool;

  constructor(options: { connectionString: string } | { pool: pg.Pool }) {
    this.#pool = 'pool' in options ? options.pool : new pg.Pool({ connectionString: options.connectionString, max: 2 });
  }

  /** Creates the table when it does not exist. Run it once at startup. */
  async migrate(): Promise<void> {
    await this.#pool.query(MIGRATION);
  }

  async start(pullRequest: number, headSha: string): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${TABLE} (pull_request, head_sha) VALUES ($1, $2)
       ON CONFLICT (pull_request) DO UPDATE SET head_sha = excluded.head_sha, started_at = now(), verdict = NULL, reason = NULL, verdict_at = NULL, merge_asked_at = NULL`,
      [pullRequest, headSha],
    );
  }

  async find(pullRequest: number): Promise<Prescreen | null> {
    const { rows } = await this.#pool.query<{ head_sha: string; verdict: Verdict | null; reason: string | null; verdict_at: Date | null; merge_asked_at: Date | null }>(
      `SELECT head_sha, verdict, reason, verdict_at, merge_asked_at FROM ${TABLE} WHERE pull_request = $1`,
      [pullRequest],
    );
    const row = rows[0];
    return row ? { headSha: row.head_sha, verdict: row.verdict, reason: row.reason, verdictAt: row.verdict_at, mergeAskedAt: row.merge_asked_at } : null;
  }

  async saveVerdict(pullRequest: number, headSha: string, verdict: Verdict, reason: string): Promise<boolean> {
    const { rowCount } = await this.#pool.query(`UPDATE ${TABLE} SET verdict = $3, reason = $4, verdict_at = now() WHERE pull_request = $1 AND head_sha = $2`, [
      pullRequest,
      headSha,
      verdict,
      reason,
    ]);
    return rowCount === 1;
  }

  async markMergeAsked(pullRequest: number, headSha: string): Promise<void> {
    await this.#pool.query(`UPDATE ${TABLE} SET merge_asked_at = now() WHERE pull_request = $1 AND head_sha = $2`, [pullRequest, headSha]);
  }
}
