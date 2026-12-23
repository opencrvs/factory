import pg from 'pg';

/** One question that `ask_team_in_slack` posted, and the session that waits for its answer. */
export interface QuestionThread {
  /** The Slack channel id. */
  channel: string;
  /** The Slack ts of the question post. The replies are in its thread. */
  ts: string;
  orgId: string;
  factoryProjectId: string;
  sessionId: string;
  threadId: string;
  resourceId: string;
  issueUrl: string;
  /** owner/repo#123 */
  item: string;
  /** The card of the session when it asked, or null when it had none. */
  workItemId: string | null;
  /** The phase of the card when the session asked. */
  askedPhase: string | null;
  postedAt: Date;
  /** The ts of the last reply that the worker read. */
  lastReplyTs: string;
  /** How many replies of people went to the session. */
  repliesDelivered: number;
  /** How many replies the agent posted in the thread. */
  agentReplies: number;
}

export type NewQuestionThread = Omit<QuestionThread, 'postedAt' | 'lastReplyTs' | 'repliesDelivered' | 'agentReplies'> & { postedAt: Date };

export interface QuestionKey {
  channel: string;
  ts: string;
}

/** The questions table. The worker reads it, and the tools of the session that asked write it. */
export interface QuestionStore {
  add(question: NewQuestionThread): Promise<void>;
  /** The questions that are not closed, oldest first. */
  open(): Promise<QuestionThread[]>;
  /** The last open question of the session, or null. */
  latestForSession(sessionId: string): Promise<QuestionThread | null>;
  /** The worker read the thread up to `lastReplyTs` and sent `delivered` replies of people to the session. */
  recordRead(key: QuestionKey, lastReplyTs: string, delivered: number): Promise<void>;
  recordAgentReply(key: QuestionKey): Promise<void>;
  close(key: QuestionKey): Promise<void>;
}

const TABLE = 'opencrvs_slack_questions';

/** The table name starts with `opencrvs_`, so that it does not collide with the tables of Mastra. */
const MIGRATION = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    channel text NOT NULL,
    ts text NOT NULL,
    org_id text NOT NULL,
    factory_project_id text NOT NULL,
    session_id text NOT NULL,
    thread_id text NOT NULL,
    resource_id text NOT NULL,
    issue_url text NOT NULL,
    item text NOT NULL,
    work_item_id text,
    asked_phase text,
    posted_at timestamptz NOT NULL,
    last_reply_ts text NOT NULL,
    replies_delivered integer NOT NULL DEFAULT 0,
    agent_replies integer NOT NULL DEFAULT 0,
    closed_at timestamptz,
    PRIMARY KEY (channel, ts)
  );
  CREATE INDEX IF NOT EXISTS ${TABLE}_open_session ON ${TABLE} (session_id, posted_at) WHERE closed_at IS NULL;
`;

interface QuestionRow {
  channel: string;
  ts: string;
  org_id: string;
  factory_project_id: string;
  session_id: string;
  thread_id: string;
  resource_id: string;
  issue_url: string;
  item: string;
  work_item_id: string | null;
  asked_phase: string | null;
  posted_at: Date;
  last_reply_ts: string;
  replies_delivered: number;
  agent_replies: number;
}

/** The questions table in PostgreSQL. */
export class PgQuestionStore implements QuestionStore {
  readonly #pool: pg.Pool;

  constructor(options: { connectionString: string } | { pool: pg.Pool }) {
    // The worker reads the table every few minutes, so two connections are enough.
    this.#pool = 'pool' in options ? options.pool : new pg.Pool({ connectionString: options.connectionString, max: 2 });
  }

  /** Creates the table when it does not exist. Run it once at startup. */
  async migrate(): Promise<void> {
    await this.#pool.query(MIGRATION);
  }

  /** Closes the connections. */
  async end(): Promise<void> {
    await this.#pool.end();
  }

  async close(key: QuestionKey): Promise<void> {
    await this.#pool.query(`UPDATE ${TABLE} SET closed_at = now() WHERE channel = $1 AND ts = $2 AND closed_at IS NULL`, [key.channel, key.ts]);
  }

  async add(question: NewQuestionThread): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${TABLE} (channel, ts, org_id, factory_project_id, session_id, thread_id, resource_id, issue_url, item, work_item_id, asked_phase, posted_at, last_reply_ts)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $2)
       ON CONFLICT (channel, ts) DO NOTHING`,
      [
        question.channel,
        question.ts,
        question.orgId,
        question.factoryProjectId,
        question.sessionId,
        question.threadId,
        question.resourceId,
        question.issueUrl,
        question.item,
        question.workItemId,
        question.askedPhase,
        question.postedAt,
      ],
    );
  }

  async open(): Promise<QuestionThread[]> {
    const { rows } = await this.#pool.query<QuestionRow>(`SELECT * FROM ${TABLE} WHERE closed_at IS NULL ORDER BY posted_at`);
    return rows.map(toQuestion);
  }

  async latestForSession(sessionId: string): Promise<QuestionThread | null> {
    const { rows } = await this.#pool.query<QuestionRow>(
      `SELECT * FROM ${TABLE} WHERE session_id = $1 AND closed_at IS NULL ORDER BY posted_at DESC LIMIT 1`,
      [sessionId],
    );
    return rows[0] ? toQuestion(rows[0]) : null;
  }

  async recordRead(key: QuestionKey, lastReplyTs: string, delivered: number): Promise<void> {
    await this.#pool.query(`UPDATE ${TABLE} SET last_reply_ts = $3, replies_delivered = replies_delivered + $4 WHERE channel = $1 AND ts = $2`, [
      key.channel,
      key.ts,
      lastReplyTs,
      delivered,
    ]);
  }

  async recordAgentReply(key: QuestionKey): Promise<void> {
    await this.#pool.query(`UPDATE ${TABLE} SET agent_replies = agent_replies + 1 WHERE channel = $1 AND ts = $2`, [key.channel, key.ts]);
  }
}

function toQuestion(row: QuestionRow): QuestionThread {
  return {
    channel: row.channel,
    ts: row.ts,
    orgId: row.org_id,
    factoryProjectId: row.factory_project_id,
    sessionId: row.session_id,
    threadId: row.thread_id,
    resourceId: row.resource_id,
    issueUrl: row.issue_url,
    item: row.item,
    workItemId: row.work_item_id,
    askedPhase: row.asked_phase,
    postedAt: row.posted_at,
    lastReplyTs: row.last_reply_ts,
    repliesDelivered: row.replies_delivered,
    agentReplies: row.agent_replies,
  };
}

/** The questions table in memory, for tests. */
export class MemoryQuestionStore implements QuestionStore {
  readonly rows: Array<QuestionThread & { closed: boolean }> = [];

  async add(question: NewQuestionThread): Promise<void> {
    if (this.#find(question)) return;
    this.rows.push({ ...question, lastReplyTs: question.ts, repliesDelivered: 0, agentReplies: 0, closed: false });
  }

  async open(): Promise<QuestionThread[]> {
    return this.rows.filter(row => !row.closed).map(({ closed: _closed, ...row }) => ({ ...row }));
  }

  async latestForSession(sessionId: string): Promise<QuestionThread | null> {
    const open = (await this.open()).filter(row => row.sessionId === sessionId);
    return open.sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())[0] ?? null;
  }

  async recordRead(key: QuestionKey, lastReplyTs: string, delivered: number): Promise<void> {
    const row = this.#find(key);
    if (!row) return;
    row.lastReplyTs = lastReplyTs;
    row.repliesDelivered += delivered;
  }

  async recordAgentReply(key: QuestionKey): Promise<void> {
    const row = this.#find(key);
    if (row) row.agentReplies += 1;
  }

  async close(key: QuestionKey): Promise<void> {
    const row = this.#find(key);
    if (row) row.closed = true;
  }

  #find(key: QuestionKey) {
    return this.rows.find(row => row.channel === key.channel && row.ts === key.ts);
  }
}
