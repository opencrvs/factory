import type { RenovateConfig } from './config.ts';
import type { Advisory, Check, RenovateGithub, RenovatePullRequest } from './github.ts';
import { readLockfile, type PackageUsage } from './lockfile.ts';
import type { NpmFacts, NpmLookup } from './npm.ts';
import { findAdvisoryIds, findUpdates, type PackageUpdate } from './pull-request-body.ts';
import { errorText, truncate } from './text.ts';

const MAX_ADVISORY_DESCRIPTION = 4000;
const MAX_DIFF = 20_000;
const MAX_FAILED_CHECKS = 6;
const MAX_LOG_EXCERPT = 3000;
const LOG_LINES_BEFORE_ERROR = 40;
// The color codes in a log, for example "\u001b[31m".
const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g;

interface LookupError {
  error: string;
}

export interface RenovateFacts {
  pr: { number: number; url: string; title: string; labels: string[]; baseBranch: string; changedFiles: string[] };
  /** The commit that the verdict is about. */
  headSha: string;
  /** The commit of the base branch that `usage` describes. */
  baseSha: string;
  updates: PackageUpdate[];
  advisories: Array<Advisory | ({ id: string } & LookupError)>;
  packages: Array<{
    name: string;
    npm: NpmFacts | LookupError;
    sourceRepository: { archived: boolean; lastPushAt: string | null } | LookupError | null;
    usage: Array<PackageUsage | ({ lockfile: string } & LookupError)>;
  }>;
  checks: { total: number; pending: string[]; failed: Array<{ name: string; url: string | null; logExcerpt: string | null }>; failedNotShown: string[] };
  manifestDiff: string;
}

/** A lookup that fails becomes a fact, so that the agent sees what is missing. */
async function orError<T>(lookup: () => Promise<T>): Promise<T | LookupError> {
  try {
    return await lookup();
  } catch (error) {
    return { error: errorText(error) };
  }
}

/** The lines before the first `##[error]`, which most likely show the cause, or the end of the log without that marker. */
export function logExcerpt(log: string): string {
  const lines = log
    .split('\n')
    .map(line => line.replace(/^\S+Z /, '').replace(ANSI_ESCAPE, '').trimEnd())
    .filter(Boolean);
  const marker = lines.findIndex(line => line.startsWith('##[error]'));
  const end = marker === -1 ? lines.length : marker + 3;
  const text = lines.slice(Math.max(0, end - LOG_LINES_BEFORE_ERROR), end).join('\n');
  // The end is nearest to the error.
  return text.length > MAX_LOG_EXCERPT ? `[truncated]\n${text.slice(-MAX_LOG_EXCERPT)}` : text;
}

export function checkName(check: Check): string {
  return check.workflow ? `${check.workflow} / ${check.name}` : check.name;
}

async function readChecks(github: RenovateGithub, checks: Check[]): Promise<RenovateFacts['checks']> {
  const failed = checks.filter(check => check.failed);
  return {
    total: checks.length,
    pending: checks.filter(check => !check.done).map(checkName),
    failed: await Promise.all(
      failed.slice(0, MAX_FAILED_CHECKS).map(async check => {
        const jobId = /\/job\/(\d+)/.exec(check.url ?? '')?.[1];
        const log = jobId ? await orError(async () => logExcerpt(await github.jobLog(Number(jobId)))) : null;
        return { name: checkName(check), url: check.url, logExcerpt: log !== null && typeof log === 'object' ? `The log could not be read: ${log.error}` : log };
      }),
    ),
    failedNotShown: failed.slice(MAX_FAILED_CHECKS).map(checkName),
  };
}

/** The diff without the lockfiles: they are long and add nothing. */
function manifestDiff(files: Array<{ filename: string; patch?: string }>): string {
  const manifests = files.filter(file => !/(^|\/)pnpm-lock\.yaml$/.test(file.filename));
  return truncate(manifests.map(file => `diff --git a/${file.filename} b/${file.filename}\n${file.patch ?? '[no patch: the diff of the file is too large]'}\n`).join(''), MAX_DIFF);
}

/** Collects what code can find with no judgement. It changes nothing. */
export async function collectFacts(config: RenovateConfig, github: RenovateGithub, npm: NpmLookup, pullRequest: RenovatePullRequest): Promise<RenovateFacts> {
  const updates = findUpdates(pullRequest.body);
  const names = [...new Set(updates.map(update => update.package))];
  const baseSha = await github.branchHead(pullRequest.baseBranch);

  const [files, checks, advisories, lockfiles] = await Promise.all([
    github.changedFiles(pullRequest.number),
    github.checks(pullRequest.headSha).then(all => readChecks(github, all.filter(check => !config.ignoredWorkflows.includes(check.workflow ?? '')))),
    Promise.all(
      findAdvisoryIds(pullRequest.body).map(async id => {
        const advisory = await orError(() => github.advisory(id));
        return 'error' in advisory ? { id, error: advisory.error } : { ...advisory, description: advisory.description && truncate(advisory.description, MAX_ADVISORY_DESCRIPTION) };
      }),
    ),
    Promise.all(config.lockfiles.map(async path => ({ path, usageOf: await orError(async () => readLockfile(await github.fileAt(path, baseSha), path)) }))),
  ]);

  const packages = await Promise.all(
    names.map(async name => {
      const versions = [...new Set(updates.filter(update => update.package === name).map(update => update.to))];
      const facts = await orError(() => npm(name, versions));
      const [owner, repo] = ('repository' in facts && facts.repository?.split('/')) || [];
      return {
        name,
        npm: facts,
        sourceRepository: owner && repo ? await orError(() => github.sourceRepository(owner, repo)) : null,
        usage: lockfiles.map(({ path, usageOf }) => (typeof usageOf === 'function' ? usageOf(name) : { lockfile: path, error: usageOf.error })),
      };
    }),
  );

  const { number, url, title, labels, baseBranch, headSha } = pullRequest;
  return { pr: { number, url, title, labels, baseBranch, changedFiles: files.map(file => file.filename) }, headSha, baseSha, updates, advisories, packages, checks, manifestDiff: manifestDiff(files) };
}
