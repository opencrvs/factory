import type { E2ESource, FlakyE2EGithub, GithubRun } from './github.ts';
import { fingerprintOf, parseRetries } from './retries.ts';
import type { E2EHistoryStore, StoredAttempt, StoredRun } from './store.ts';
import { readZip } from './zip.ts';

const RETRIES_ARTIFACT = /^retries-shard-(\d+)-attempt-(\d+)$/;
/** opencrvs-core names it playwright-report-shard-<n>-<run>-<attempt>, testland playwright-report-e2e-shard-<n>-<run>-<attempt>. */
const REPORT_ARTIFACT = /^playwright-report(?:-e2e)?-shard-(\d+)-(\d+)-(\d+)$/;

/**
 * A cancelled run stopped some shards in the middle of a test, so the input
 * reads only runs that ran to the end.
 */
const READ_CONCLUSIONS = new Set(['success', 'failure']);

/** The runs of the sources that started at `since` or later, and that the input did not read yet. */
export async function runsToRead(
  github: FlakyE2EGithub,
  history: E2EHistoryStore,
  sources: readonly E2ESource[],
  since: Date,
): Promise<{ runs: Array<{ source: E2ESource; run: GithubRun }>; listed: number; errors: string[] }> {
  const runs: Array<{ source: E2ESource; run: GithubRun }> = [];
  const errors: string[] = [];
  let listed = 0;
  for (const source of sources) {
    try {
      const completed = (await github.listRuns(source, since)).filter(run => READ_CONCLUSIONS.has(run.conclusion ?? ''));
      listed += completed.length;
      const read = await history.readAttempts(repositoryOf(source), completed.map(run => run.id));
      const done = new Set(read.map(({ runId, runAttempt }) => `${runId}#${runAttempt}`));
      for (const run of completed) if (!done.has(`${run.id}#${run.attempt}`)) runs.push({ source, run });
    } catch (error) {
      errors.push(`Could not list the runs of ${source.owner}/${source.repo} ${source.workflow}: ${messageOf(error)}`);
    }
  }
  return { runs, listed, errors };
}

export interface RunReadResult {
  /** The attempts of the run that the input read now. */
  attempts: number;
  artifacts: number;
  /** The tests with more than one attempt. */
  tests: number;
  /** The tests that were new in the history. */
  added: number;
  /** The artifacts or records that the input could not read. */
  problems: string[];
}

/**
 * Downloads the retries-shard-* artifacts of each attempt of the run that the
 * input did not read yet, and writes the tests to the history.
 */
export async function readRun(github: FlakyE2EGithub, history: E2EHistoryStore, source: E2ESource, run: GithubRun): Promise<RunReadResult> {
  const repository = repositoryOf(source);
  const result: RunReadResult = { attempts: 0, artifacts: 0, tests: 0, added: 0, problems: [] };
  const artifacts = (await github.listArtifacts(source, run.id)).filter(artifact => !artifact.expired);
  const reports = new Map<string, number>();
  const retriesByAttempt = new Map<number, Array<{ id: number; shard: number }>>();
  for (const artifact of artifacts) {
    const report = REPORT_ARTIFACT.exec(artifact.name);
    if (report && Number(report[2]) === run.id) reports.set(`${report[1]}#${report[3]}`, artifact.id);
    const retries = RETRIES_ARTIFACT.exec(artifact.name);
    if (retries) {
      const attempt = Number(retries[2]);
      retriesByAttempt.set(attempt, [...(retriesByAttempt.get(attempt) ?? []), { id: artifact.id, shard: Number(retries[1]) }]);
    }
  }

  const read = new Set((await history.readAttempts(repository, [run.id])).map(({ runAttempt }) => runAttempt));
  for (const [runAttempt, shards] of [...retriesByAttempt].sort(([a], [b]) => a - b)) {
    if (read.has(runAttempt)) continue;
    const stored: StoredRun = {
      repository,
      runId: run.id,
      runAttempt,
      workflow: source.workflow,
      event: run.event,
      branch: source.branch ? source.branch(run) : run.branch,
      headSha: source.coreRef ? source.coreRef(run) : run.headSha,
      prNumber: run.pullRequests[0] ?? null,
      // GitHub gives the conclusion of the latest attempt only.
      conclusion: runAttempt === run.attempt ? run.conclusion : null,
      mainline: source.mainline(run),
      // The link of the run shows its latest attempt.
      url: run.attempt === 1 ? run.url : `${run.url.replace(/\/attempts\/\d+$/, '')}/attempts/${runAttempt}`,
      createdAt: run.createdAt,
      artifacts: shards.length,
    };
    const tests: StoredAttempt[] = [];
    for (const { id, shard } of shards.sort((a, b) => a.shard - b.shard)) {
      const file = readZip(await github.downloadArtifact(source, id)).get('retries.json');
      if (!file) {
        result.problems.push(`${stored.url}: the artifact of shard ${shard} has no retries.json.`);
        continue;
      }
      let parsed;
      try {
        parsed = parseRetries(file.toString('utf8'));
      } catch (error) {
        result.problems.push(`${stored.url}: shard ${shard}: ${messageOf(error)}`);
        continue;
      }
      if (parsed.invalid > 0) result.problems.push(`${stored.url}: shard ${shard} has ${parsed.invalid} records without the fields of a test.`);
      const reportId = reports.get(`${shard}#${runAttempt}`);
      for (const test of parsed.tests) {
        tests.push({
          repository,
          runId: run.id,
          runAttempt,
          shard,
          file: test.file,
          line: test.line ?? null,
          title: test.title,
          fingerprint: fingerprintOf(test.file, test.title),
          outcome: test.outcome,
          attempts: test.attempts,
          firstError: test.firstError,
          retryCostMs: test.retryCostMs,
          mainline: stored.mainline,
          branch: stored.branch,
          headSha: stored.headSha,
          prNumber: stored.prNumber,
          runUrl: stored.url,
          reportUrl: reportId ? `https://github.com/${repository}/actions/runs/${run.id}/artifacts/${reportId}` : null,
          runCreatedAt: run.createdAt,
        });
      }
    }
    result.added += await history.saveRun(stored, dedupe(tests));
    result.attempts++;
    result.artifacts += shards.length;
    result.tests += tests.length;
  }
  return result;
}

/** A test runs in one shard. Keep the first record when a run has a test twice. */
function dedupe(tests: StoredAttempt[]): StoredAttempt[] {
  const seen = new Set<string>();
  return tests.filter(test => {
    const key = `${test.file}\n${test.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function repositoryOf(source: Pick<E2ESource, 'owner' | 'repo'>): string {
  return `${source.owner}/${source.repo}`;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
