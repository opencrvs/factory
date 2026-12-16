import type { FindingInput } from './finding.ts';
import type { FindingGithub, FoundIssue } from './github.ts';
import type { ClaimedFinding, FilingRecord, FindingStore, StoredFinding } from './store.ts';

/** A finding like the ones that the flaky-e2e input files. */
export function flakyFinding(overrides: Partial<FindingInput> = {}): FindingInput {
  return {
    title: 'Flaky E2E test: declaration is sent for approval',
    summary: 'The test failed on its first attempt and passed on a retry in 4 of 12 runs.',
    source: 'flaky-e2e',
    kind: 'flaky',
    fingerprint: 'packages/testland/e2e/testcases/birth/declaration.spec.ts › declaration is sent for approval',
    evidence: {
      text: '4 flaky runs in 7 days. 720s lost to retries.\n\n`Test timeout of 180000ms exceeded.`',
      links: [{ label: 'Run 48532794804', url: 'https://github.com/opencrvs/opencrvs-core/actions/runs/48532794804' }],
    },
    reproduction:
      '```sh\nnpx playwright test packages/testland/e2e/testcases/birth/declaration.spec.ts -g "declaration is sent for approval" --repeat-each=30 --retries=0\n```',
    dryRun: false,
    ...overrides,
  };
}

/** A GitHub with issues in memory. It records each change. */
export class FakeGithub implements FindingGithub {
  readonly issues = new Map<number, FoundIssue & { title: string; body: string; labels: string[] }>();
  readonly comments: Array<{ issueNumber: number; body: string }> = [];
  readonly projectItems: Array<{ issueNodeId: string; textFields: Record<string, string> }> = [];
  /** Makes addToProject fail, like a project that the app cannot write. */
  projectError: Error | undefined;
  /** Makes createIssue fail, like a GitHub outage. */
  createError: Error | undefined;
  /** Waits this long in createIssue, so that calls at the same time overlap. */
  createDelayMs = 0;
  #nextNumber: number;

  /** `firstNumber` is the number of the first issue that the fake files. */
  constructor(firstNumber = 100) {
    this.#nextNumber = firstNumber;
  }

  /** Adds an issue that a person or an earlier run filed. */
  addIssue(number: number, state: FoundIssue['state']): FoundIssue {
    const issue = { number, url: issueUrl(number), state, title: 'Earlier issue', body: '', labels: [] };
    this.issues.set(number, issue);
    return issue;
  }

  /** Every change on GitHub, so that a test can check that a dry run changes nothing. */
  get writes(): number {
    return this.issues.size + this.comments.length + this.projectItems.length;
  }

  async getIssue(number: number): Promise<FoundIssue | null> {
    const issue = this.issues.get(number);
    return issue ? { number: issue.number, url: issue.url, state: issue.state } : null;
  }

  async createIssue(issue: { title: string; body: string; labels: string[] }): Promise<FoundIssue & { nodeId: string }> {
    if (this.createDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.createDelayMs));
    if (this.createError) throw this.createError;
    const number = this.#nextNumber++;
    const created = { number, url: issueUrl(number), state: 'open' as const, ...issue };
    this.issues.set(number, created);
    return { number, url: created.url, state: 'open', nodeId: `I_${number}` };
  }

  async comment(issueNumber: number, body: string): Promise<{ url: string }> {
    this.comments.push({ issueNumber, body });
    return { url: `${issueUrl(issueNumber)}#issuecomment-${this.comments.length}` };
  }

  async addToProject(issueNodeId: string, textFields: Record<string, string>): Promise<string[]> {
    if (this.projectError) throw this.projectError;
    this.projectItems.push({ issueNodeId, textFields });
    return Object.keys(textFields);
  }
}

function issueUrl(number: number): string {
  return `https://github.com/opencrvs/opencrvs-core/issues/${number}`;
}

/**
 * The findings table in memory. Calls run one after the other, like calls for
 * the same fingerprint in PostgreSQL. When `work` fails, nothing is written.
 */
export class MemoryFindingStore implements FindingStore {
  readonly rows = new Map<string, StoredFinding>();
  readonly actions: Array<FilingRecord & { fingerprint: string; source: string; at: Date }> = [];
  readonly #now: () => Date;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(now: () => Date) {
    this.#now = now;
  }

  async filedIssues(source: string): Promise<Array<{ fingerprint: string; issueNumber: number }>> {
    return [...this.rows.values()]
      .filter(row => row.source === source && row.issueNumber !== null)
      .map(row => ({ fingerprint: row.fingerprint, issueNumber: row.issueNumber! }))
      .sort((a, b) => a.issueNumber - b.issueNumber);
  }

  claim<T>(key: { fingerprint: string; source: string; kind: StoredFinding['kind'] }, work: (claimed: ClaimedFinding) => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      const at = this.#now();
      const row = this.rows.get(key.fingerprint) ?? {
        ...key,
        issueNumber: null,
        issueUrl: null,
        issueState: null,
        firstSeen: at,
        lastSeen: at,
        seenCount: 0,
      };
      const records: FilingRecord[] = [];
      const result = await work({
        row: { ...row },
        newIssuesSince: async (since, dryRun) =>
          this.actions.filter(
            action => action.source === key.source && action.dryRun === dryRun && ['created', 'regression'].includes(action.action) && action.at >= since,
          ).length,
        record: async record => {
          records.push(record);
        },
      });
      for (const record of records) {
        Object.assign(row, {
          lastSeen: at,
          seenCount: row.seenCount + 1,
          ...(record.issue ? { issueNumber: record.issue.number, issueUrl: record.issue.url, issueState: record.issue.state } : {}),
        });
        this.actions.push({ ...record, fingerprint: key.fingerprint, source: key.source, at });
      }
      this.rows.set(key.fingerprint, row);
      return result;
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
