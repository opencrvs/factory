import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { E2EPodsGithub } from './github.ts';
import { invalidRequest, JOB_SELECTOR, MAX_ACTIVE_JOBS, MAX_REPEAT_EACH, playwrightCounts, testJob, type E2EPodsConfig } from './job.ts';
import type { KubeApi, KubeJob } from './kube.ts';

export interface E2EPodsToolsOptions {
  config: E2EPodsConfig;
  kube: KubeApi;
  github: E2EPodsGithub;
  /** Who started a run, for the annotation of the job. */
  originOf?: (requestContext: RequestContext | undefined) => string;
  /** For tests. */
  now?: () => Date;
}

const REF = /^(?!-)[A-Za-z0-9._/-]{1,200}$/;
const JOB_NAME = /^e2e-test-[a-z0-9]{1,10}$/;
/** A CI run that is in one of these states uses the E2E environment now. */
const BUSY = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
/** The CI runs that the tools look at: an E2E run takes about one hour. */
const CI_LOOKBACK_MS = 6 * 60 * 60_000;
const MAX_LOG_CHARS = 30_000;
/** e2e_test_result gives this many lines from the end of the log of a test pod, without the noise of the install. */
const RESULT_LOG_LINES = 80;
/** Lines of the install that say nothing about the test. */
const LOG_NOISE = [/^npm warn /, /WARN\s+Unsupported engine/, /defines `declaration` at the top level/];

/** The end of the log of a test pod, without the noise of the install. */
export function resultLog(log: string): string {
  const lines = log.split('\n').filter(line => !LOG_NOISE.some(noise => noise.test(line.replace(/\x1b\[[0-9;]*m/g, ''))));
  return lastChars(lines.slice(-RESULT_LOG_LINES).join('\n'), MAX_LOG_CHARS);
}

export function isActive(job: KubeJob): boolean {
  return job.completedAt === null && job.succeeded === 0 && job.failed === 0;
}

/** Starts a test pod, after the checks. */
export async function runTest(
  options: E2EPodsToolsOptions,
  input: { ref: string; file: string; testName: string; repeatEach: number },
  origin: string,
): Promise<{ status: 'started' | 'refused'; message: string; job?: string; commit?: string }> {
  const { config, kube, github } = options;
  const now = options.now ?? (() => new Date());
  if (!REF.test(input.ref)) return { status: 'refused', message: 'The ref must be a branch, a tag or a commit SHA.' };
  const commit = await github.resolveCommit(input.ref);
  if (!commit) return { status: 'refused', message: `${config.repository.owner}/${config.repository.repo} has no branch, tag or commit "${input.ref}".` };
  const request = { commit, file: input.file, testName: input.testName.trim(), repeatEach: input.repeatEach };
  const invalid = invalidRequest(request);
  if (invalid) return { status: 'refused', message: invalid };

  const active = (await kube.listJobs(config.runsNamespace, JOB_SELECTOR)).filter(isActive);
  if (active.length >= MAX_ACTIVE_JOBS) {
    return {
      status: 'refused',
      message: `${active.length} test pod runs now (${active.map(job => job.name).join(', ')}). At most ${MAX_ACTIVE_JOBS} can run at the same time, because they share the E2E environment. Try again later.`,
    };
  }
  const busy = (await github.ciRuns(new Date(now().getTime() - CI_LOOKBACK_MS))).filter(run => BUSY.has(run.status));
  if (busy.length > 0) {
    return {
      status: 'refused',
      message: `An E2E run of CI uses the E2E environment now (${busy.map(run => run.url).join(', ')}). It clears the data of the environment, so a test pod would give a wrong result. Try again when it ends.`,
    };
  }

  const created = await kube.createJob(config.runsNamespace, testJob(config, request, origin));
  return {
    status: 'started',
    job: created.name,
    commit,
    message: `The test pod ${created.name} runs ${request.file} with the test name "${request.testName}" ${request.repeatEach} times, at ${commit.slice(0, 12)}. The install takes about 5 minutes, and each run of the test up to 3 minutes. Call e2e_test_result with the job name to read the result.`,
  };
}

/** The state and the result of a test pod. */
export async function testResult(options: E2EPodsToolsOptions, name: string) {
  const { config, kube, github } = options;
  const now = options.now ?? (() => new Date());
  if (!JOB_NAME.test(name)) return { status: 'refused' as const, message: 'The job name must be a name that e2e_run_test gave, such as e2e-test-abc12.' };
  const job = await kube.getJob(config.runsNamespace, name);
  if (!job || job.annotations['opencrvs.org/commit'] === undefined) {
    return { status: 'not-found' as const, message: `There is no test pod ${name}. Kubernetes deletes a test pod one day after it ends.` };
  }
  const pod = (await kube.listPods(config.runsNamespace, `job-name=${name}`)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  let log = '';
  if (pod && pod.phase !== 'Pending') {
    try {
      log = await kube.podLog(config.runsNamespace, pod.name, { tailLines: 300 });
    } catch (error) {
      log = `The log could not be read: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const end = job.completedAt ?? now();
  const overlapping = (await github.ciRuns(new Date(job.createdAt.getTime() - CI_LOOKBACK_MS))).filter(
    run => run.createdAt <= end && (BUSY.has(run.status) ? true : run.updatedAt >= job.createdAt),
  );
  const exitCode = /^E2E_EXIT_CODE=(\d+)$/m.exec(log)?.[1];
  const status = isActive(job) ? 'running' : job.succeeded > 0 ? 'passed' : 'failed';
  return {
    status,
    job: name,
    commit: job.annotations['opencrvs.org/commit'],
    file: job.annotations['opencrvs.org/file'],
    testName: job.annotations['opencrvs.org/test-name'],
    repeatEach: Number(job.annotations['opencrvs.org/repeat-each']),
    pod: pod ? { name: pod.name, phase: pod.phase, containers: pod.containers } : null,
    counts: playwrightCounts(log),
    ...(exitCode !== undefined ? { exitCode: Number(exitCode) } : {}),
    ...(job.failedReason ? { failedReason: job.failedReason } : {}),
    warnings: overlapping.map(
      run => `The E2E run of CI ${run.url} used the E2E environment while the test pod ran. It clears the data of the environment, so a failure in that time can come from it.`,
    ),
    log: resultLog(log),
  };
}

/** The agent tools that start a test pod and read the pods of the E2E environment. */
export function createE2EPodsTools(options: E2EPodsToolsOptions) {
  const { config, kube } = options;
  const origin = (context: { requestContext?: RequestContext } | undefined) => options.originOf?.(context?.requestContext) ?? 'factory';
  const now = options.now ?? (() => new Date());
  const tools: Record<string, ReturnType<typeof createTool>> = {
    e2e_run_test: createTool({
      id: 'e2e_run_test',
      description: [
        `Run one E2E test of ${config.repository.owner}/${config.repository.repo} many times with no retries, in a test pod, against the E2E environment ${config.domain}.`,
        'Use it to reproduce a flaky test and to prove a fix, as a count such as "6 failures in 30 runs".',
        `The pod downloads the tests at the ref, installs them as the E2E job of CI does, and runs "npx playwright test <file> --grep <test name> --repeat-each=<n> --retries=0" from packages/testland.`,
        `At most ${MAX_ACTIVE_JOBS} test pod runs at a time, and the tool refuses to start while an E2E run of CI uses the environment.`,
        'It returns at once with the name of the job. Read the result with e2e_test_result.',
      ].join(' '),
      inputSchema: z.object({
        ref: z.string().default('develop').describe('The branch, tag or commit SHA of the tests. Push a branch first to run a change.'),
        file: z.string().describe('The spec file from packages/testland, such as e2e/testcases/form-state/form-state.spec.ts.'),
        testName: z.string().describe('The title of the test, or a part of it. The pod runs each test in the file whose title has this text.'),
        repeatEach: z.number().int().min(1).max(MAX_REPEAT_EACH).default(30).describe('How many times to run the test.'),
      }),
      execute: async (input, context) => runTest(options, input, origin(context)),
    }),
    e2e_test_result: createTool({
      id: 'e2e_test_result',
      description:
        `Read the state and the result of a test pod that e2e_run_test started: running, passed or failed, the counts of Playwright, the exit code, the last ${RESULT_LOG_LINES} lines of the log without the noise of the install, and a warning when an E2E run of CI used the environment at the same time.`,
      inputSchema: z.object({ job: z.string().describe('The job name that e2e_run_test gave.') }),
      execute: async input => testResult(options, input.job),
    }),
  };

  const [first, ...rest] = config.readNamespaces;
  if (first) {
    const namespace = z.enum([first, ...rest]).describe(`The namespace: ${config.readNamespaces.join(' or ')}.`);
    tools.e2e_environment_pods = createTool({
      id: 'e2e_environment_pods',
      description: `List the pods of the E2E environment (${config.readNamespaces.join(', ')}): the phase, the ready containers, the restarts and the age. The tool can only read.`,
      inputSchema: z.object({ namespace }),
      execute: async input => {
        const pods = await kube.listPods(input.namespace);
        return {
          pods: pods.map(pod => ({
            name: pod.name,
            phase: pod.phase,
            ready: `${pod.containers.filter(container => container.ready).length}/${pod.containers.length}`,
            restarts: pod.containers.reduce((sum, container) => sum + container.restarts, 0),
            states: pod.containers.map(container => `${container.name}: ${container.state}`),
            ageMinutes: Math.round((now().getTime() - pod.createdAt.getTime()) / 60_000),
          })),
        };
      },
    });
    tools.e2e_environment_logs = createTool({
      id: 'e2e_environment_logs',
      description: `Read the log of a pod of the E2E environment (${config.readNamespaces.join(', ')}), for example the gateway or the events service at the time of a failed test. The tool can only read.`,
      inputSchema: z.object({
        namespace,
        pod: z.string().regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/).describe('The name of the pod, from e2e_environment_pods.'),
        container: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).optional().describe('The container, when the pod has more than one.'),
        sinceMinutes: z.number().int().min(1).max(24 * 60).default(30).describe('Read the lines of this many minutes before now.'),
        tailLines: z.number().int().min(1).max(2000).default(300).describe('Read at most this many lines from the end.'),
      }),
      execute: async input => {
        const log = await kube.podLog(input.namespace, input.pod, { container: input.container, tailLines: input.tailLines, sinceSeconds: input.sinceMinutes * 60 });
        return { log: lastChars(log, MAX_LOG_CHARS) };
      },
    });
  }
  return tools;
}

function lastChars(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(text.length - max)}`;
}
