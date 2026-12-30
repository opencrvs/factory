import type { PullRequestCard } from './card.ts';
import { RENOVATE_CONFIG } from './config.ts';
import type { Check, MergeState, RenovateGithub, RenovatePullRequest } from './github.ts';
import type { Prescreen, PrescreenStore, Verdict } from './store.ts';
import type { RenovateToolsOptions } from './tools.ts';

export const COMMIT_A = 'a'.repeat(40);
export const COMMIT_B = 'b'.repeat(40);
export const BASE_COMMIT = 'c'.repeat(40);

export const CARD: PullRequestCard = { board: 'renovate', stage: 'prescreen', pullRequestUrl: 'https://github.com/opencrvs/opencrvs-core/pull/14580' };

/** The start of the body of opencrvs-core#14580, with a release note that names another advisory. */
export const BODY = `This PR contains the following updates:

| Package | Change | [Age](https://docs.renovatebot.com/merge-confidence/) | [Confidence](https://docs.renovatebot.com/merge-confidence/) |
|---|---|---|---|
| [serve-handler>minimatch](https://redirect.github.com/isaacs/minimatch) | [\`3.1.5\` → \`11.0.8\`](https://renovatebot.com/diffs/npm/minimatch/3.1.5/11.0.8) | ![age](https://developer.mend.io/api/mc/badges/age/npm/minimatch/11.0.8?slim=true) | ![confidence](https://developer.mend.io/api/mc/badges/confidence/npm/minimatch/3.1.5/11.0.8?slim=true) |

---

### minimatch: minimatch.escape() output matches more or less than the literal input
[CVE-2026-140006](https://nvd.nist.gov/vuln/detail/CVE-2026-140006) / [GHSA-c859-jr93-m5j4](https://redirect.github.com/advisories/GHSA-c859-jr93-m5j4)

The text can also name GHSA-37g9-w4hg-h9qr.

### Release Notes

### v11.0.8
[GHSA-ghv9-86vm-4v8m](https://redirect.github.com/advisories/GHSA-ghv9-86vm-4v8m)
`;

export const LOCKFILE = `
lockfileVersion: '9.0'
overrides:
  serve-handler>minimatch: 3.1.5
  minimatch@>=9 <10: 9.0.9
  minimatch-extra: 1.0.0
importers:
  .:
    devDependencies:
      serve: { specifier: ^14.0.0, version: 14.2.0 }
  packages/events:
    dependencies:
      minimatch: { specifier: ^9.0.0, version: 9.0.9 }
      commons: { specifier: 'workspace:*', version: link:../commons }
snapshots:
  serve@14.2.0:
    dependencies: { serve-handler: 6.1.6(supports-color@8.1.1) }
  serve-handler@6.1.6(supports-color@8.1.1):
    dependencies: { minimatch: 3.1.5, old-minimatch: minimatch@2.0.0 }
  minimatch@2.0.0: {}
  minimatch@3.1.5: {}
  minimatch@9.0.9: {}
`;

/** GitHub with one Renovate pull request. It records each read. */
export class FakeRenovateGithub implements RenovateGithub {
  readonly reads: string[] = [];
  pull: RenovatePullRequest = {
    number: 14580,
    url: 'https://github.com/opencrvs/opencrvs-core/pull/14580',
    title: 'chore(deps): update dependency serve-handler>minimatch to v11 [security]',
    body: BODY,
    author: 'renovate[bot]',
    labels: ['Security'],
    state: 'open',
    headSha: COMMIT_A,
    baseBranch: 'develop',
  };
  checkList: Check[] = [];
  logs = new Map<number, string>();
  /** Runs when the tool reads the changed files, for example to push a commit during the lookups. */
  onChangedFiles: () => void = () => {};
  /** Makes the lookups of the advisory and the lockfiles fail. */
  lookupError: Error | undefined;

  async pullRequest(number: number): Promise<RenovatePullRequest> {
    this.reads.push(`pull ${number}`);
    return { ...this.pull };
  }
  merge: MergeState = { mergeable: 'MERGEABLE', reviewDecision: 'APPROVED' };
  /** The attempt of each workflow run. A run that is not here is in its first attempt. */
  attempts = new Map<number, number>();

  async mergeState(): Promise<MergeState> {
    return this.merge;
  }
  async runAttempt(runId: number): Promise<number> {
    return this.attempts.get(runId) ?? 1;
  }
  async branchHead(): Promise<string> {
    return BASE_COMMIT;
  }
  async changedFiles(): Promise<Array<{ filename: string; patch?: string }>> {
    this.onChangedFiles();
    return [{ filename: 'package.json', patch: '+"serve-handler>minimatch": "11.0.8"' }, { filename: 'pnpm-lock.yaml', patch: '+lockfile' }];
  }
  async checks(sha: string): Promise<Check[]> {
    this.reads.push(`checks ${sha}`);
    return this.checkList;
  }
  async jobLog(jobId: number): Promise<string> {
    const log = this.logs.get(jobId);
    if (log === undefined) throw new Error('Gone');
    return log;
  }
  async fileAt(path: string, ref: string): Promise<string> {
    this.reads.push(`${path}@${ref}`);
    if (this.lookupError) throw this.lookupError;
    return LOCKFILE;
  }
  async advisory(id: string) {
    if (this.lookupError) throw this.lookupError;
    return { id, cve: 'CVE-2026-140006', url: `https://github.com/advisories/${id}`, summary: 'minimatch.escape()', severity: 'medium', description: 'x'.repeat(5000), vulnerabilities: [] };
  }
  async sourceRepository() {
    return { archived: false, lastPushAt: '2026-12-01T00:00:00Z' };
  }
}

export class MemoryPrescreenStore implements PrescreenStore {
  readonly rows = new Map<number, Prescreen>();

  async start(pullRequest: number, headSha: string): Promise<void> {
    this.rows.set(pullRequest, { headSha, verdict: null, reason: null, verdictAt: null, mergeAskedAt: null });
  }
  async find(pullRequest: number): Promise<Prescreen | null> {
    return this.rows.get(pullRequest) ?? null;
  }
  async saveVerdict(pullRequest: number, headSha: string, verdict: Verdict, reason: string): Promise<boolean> {
    if (this.rows.get(pullRequest)?.headSha !== headSha) return false;
    this.rows.set(pullRequest, { headSha, verdict, reason, verdictAt: new Date(), mergeAskedAt: null });
    return true;
  }
  async markMergeAsked(pullRequest: number, headSha: string): Promise<void> {
    const row = this.rows.get(pullRequest);
    if (row?.headSha === headSha) this.rows.set(pullRequest, { ...row, mergeAskedAt: new Date() });
  }
}

export function fakeOptions() {
  const github = new FakeRenovateGithub();
  const store = new MemoryPrescreenStore();
  const options: RenovateToolsOptions = {
    config: RENOVATE_CONFIG,
    github,
    store,
    npm: async (_name, versions) => ({
      targets: versions.map(version => ({ version, publishedAt: null, ageInDays: null, deprecated: null })),
      latestVersion: '11.0.8',
      latestDeprecated: null,
      lastPublishAt: null,
      repository: 'isaacs/minimatch',
    }),
    boardKey: 'renovate',
    prescreenPhase: 'prescreen',
    cardOf: async () => CARD,
  };
  return { github, store, options };
}
