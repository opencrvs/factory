import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';

import type { createFileFindingTool, FileFindingResult } from '../findings/file-finding.ts';
import { findingInputSchema } from '../findings/finding.ts';
import { closeTheLoop } from './close-loop.ts';
import { messageOf, readRun, repositoryOf, runsToRead } from './collect.ts';
import { E2E_SOURCES, type E2ESource, type FlakyE2EGithub } from './github.ts';
import { planFindings, type FiledIssues } from './plan.ts';
import type { E2EHistoryStore } from './store.ts';

/** The settings of the input. parseFlakyE2ESettings() reads them from the environment. */
export interface FlakyE2ESettings {
  /** True: the input reads and scores, but changes nothing on GitHub. Only Riku turns it off. */
  dryRun: boolean;
  /** The UTC hour of the daily run. */
  runHourUtc: number;
  /** The flaky runs in the window that make a test a finding. */
  threshold: number;
  windowDays: number;
}

/** The daily run reads the runs of the last 48 hours: 24 hours and an overlap for runs that were still running. */
export const DEFAULT_LOOKBACK_HOURS = 48;

export interface FlakyE2EDeps {
  github: FlakyE2EGithub;
  history: E2EHistoryStore;
  findings: FiledIssues;
  fileFinding: ReturnType<typeof createFileFindingTool>;
  settings: FlakyE2ESettings;
  sources?: readonly E2ESource[];
  /** For tests. */
  now?: () => Date;
}

const workflowInputSchema = z.object({
  lookbackHours: z
    .number()
    .int()
    .min(1)
    .max(24 * 30)
    .optional()
    .describe(`Read the runs that started in this many hours before now. The daily run reads ${DEFAULT_LOOKBACK_HOURS}.`),
  dryRun: z
    .boolean()
    .optional()
    .describe('true makes this run a dry run. false cannot turn off the dry run of FLAKY_E2E_DRY_RUN.'),
});

const runRefSchema = z.object({
  source: z.string(),
  id: z.number().int(),
  attempt: z.number().int(),
  event: z.string(),
  branch: z.string().nullable(),
  headSha: z.string().nullable(),
  pullRequests: z.array(z.number().int()),
  conclusion: z.string().nullable(),
  createdAt: z.string(),
  url: z.string(),
  title: z.string(),
});

const readResultSchema = z.object({
  runId: z.number().int(),
  attempts: z.number().int(),
  artifacts: z.number().int(),
  tests: z.number().int(),
  added: z.number().int(),
  problems: z.array(z.string()),
  error: z.string().optional(),
});

const plannedTestSchema = z.object({
  fingerprint: z.string(),
  title: z.string(),
  flakyRuns: z.number().int(),
  runs: z.number().int(),
  rate: z.number(),
  timeLostMs: z.number(),
  issueNumber: z.number().int().nullable(),
  decision: z.enum(['file', 'below-threshold-after-fix', 'no-new-runs']),
  note: z.string(),
});

const filingSchema = z.object({
  fingerprint: z.string(),
  action: z.string(),
  wouldDo: z.string().optional(),
  issueNumber: z.number().int().optional(),
  message: z.string(),
});

const collectOutputSchema = z.object({ since: z.string(), listed: z.number().int(), runs: z.array(runRefSchema), errors: z.array(z.string()) });

const scoreOutputSchema = z.object({
  dryRun: z.boolean(),
  windowStart: z.string(),
  runs: z.number().int(),
  testsWithRetries: z.number().int(),
  tests: z.array(plannedTestSchema),
  findings: z.array(findingInputSchema),
  filed: z.array(z.object({ fingerprint: z.string(), newestRunAt: z.string() })),
  read: z.object({ attempts: z.number().int(), artifacts: z.number().int(), tests: z.number().int(), problems: z.array(z.string()) }),
});

const summarySchema = z.object({
  dryRun: z.boolean(),
  since: z.string(),
  windowStart: z.string(),
  runsListed: z.number().int(),
  runAttemptsRead: z.number().int(),
  artifactsRead: z.number().int(),
  testsWithRetriesRead: z.number().int(),
  runsInWindow: z.number().int(),
  testsWithRetriesInWindow: z.number().int(),
  overThreshold: z.array(plannedTestSchema),
  filings: z.array(filingSchema),
  loopChecks: z.array(
    z.object({ issueNumber: z.number().int(), fixPr: z.number().int(), result: z.string(), runs: z.number().int(), flakyRuns: z.number().int(), actions: z.array(z.string()) }),
  ),
  problems: z.array(z.string()),
});

export type FlakyE2ESummary = z.output<typeof summarySchema>;

/** The dry run of the setting always wins. A run can only add a dry run. */
function isDryRun(settings: FlakyE2ESettings, input: { dryRun?: boolean } | undefined): boolean {
  return settings.dryRun || input?.dryRun === true;
}

function sourceKey(source: E2ESource): string {
  return `${repositoryOf(source)}/${source.workflow}`;
}

/**
 * The `flaky-e2e` input. It finds and files. It uses no model.
 * 1. Collect: the completed E2E runs of the sources that the input did not read yet.
 * 2. Store: for each run, the tests of its retries-shard-* artifacts go to the history.
 * 3. Score: the tests with `threshold` or more flaky runs in the window.
 * 4. File: fileFinding, for each test over the threshold.
 * 5. Close the loop: the issues whose fix merged 14 days ago.
 */
export function createFlakyE2EWorkflow(deps: FlakyE2EDeps) {
  const sources = deps.sources ?? E2E_SOURCES;
  const now = deps.now ?? (() => new Date());
  const sourceByKey = new Map(sources.map(source => [sourceKey(source), source]));

  const collect = createStep({
    id: 'collect',
    description: 'Lists the completed E2E runs that the input did not read yet.',
    inputSchema: workflowInputSchema,
    outputSchema: collectOutputSchema,
    execute: async ({ inputData }) => {
      const since = new Date(now().getTime() - (inputData.lookbackHours ?? DEFAULT_LOOKBACK_HOURS) * 60 * 60_000);
      const { runs, listed, errors } = await runsToRead(deps.github, deps.history, sources, since);
      for (const error of errors) console.warn(`[flaky-e2e] ${error}`);
      // With no source, the run has nothing to score. A failed run is tried again later on the same day.
      if (errors.length > 0 && errors.length === sources.length) throw new Error(`The input could not list the runs of any source. ${errors.join(' ')}`);
      return {
        since: since.toISOString(),
        listed,
        runs: runs.map(({ source, run }) => ({ source: sourceKey(source), ...run, createdAt: run.createdAt.toISOString() })),
        errors,
      };
    },
  });

  const store = createStep({
    id: 'store',
    description: 'Downloads the retries-shard-* artifacts of one run and writes its tests to the history.',
    inputSchema: runRefSchema,
    outputSchema: readResultSchema,
    execute: async ({ inputData }) => {
      const source = sourceByKey.get(inputData.source);
      const empty = { runId: inputData.id, attempts: 0, artifacts: 0, tests: 0, added: 0, problems: [] };
      if (!source) return { ...empty, error: `The input has no source ${inputData.source}.` };
      try {
        const read = await readRun(deps.github, deps.history, source, { ...inputData, createdAt: new Date(inputData.createdAt) });
        return { runId: inputData.id, ...read };
      } catch (error) {
        // One run must not stop the others. The next daily run reads it again.
        const message = `Could not read the run ${inputData.url}: ${messageOf(error)}`;
        console.warn(`[flaky-e2e] ${message}`);
        return { ...empty, error: message };
      }
    },
  });

  const score = createStep({
    id: 'score',
    description: 'Scores the tests in the window, and makes a finding for each test over the threshold.',
    inputSchema: z.array(readResultSchema),
    outputSchema: scoreOutputSchema,
    execute: async ({ inputData, getInitData }) => {
      const dryRun = isDryRun(deps.settings, getInitData<z.infer<typeof workflowInputSchema>>());
      const plan = await planFindings(deps, { now: now(), windowDays: deps.settings.windowDays, threshold: deps.settings.threshold, dryRun });
      return {
        dryRun,
        windowStart: plan.windowStart.toISOString(),
        runs: plan.runs,
        testsWithRetries: plan.testsWithRetries,
        tests: plan.tests,
        findings: plan.findings,
        filed: plan.filed.map(({ fingerprint, newestRunAt }) => ({ fingerprint, newestRunAt: newestRunAt.toISOString() })),
        read: {
          attempts: inputData.reduce((sum, read) => sum + read.attempts, 0),
          artifacts: inputData.reduce((sum, read) => sum + read.artifacts, 0),
          tests: inputData.reduce((sum, read) => sum + read.tests, 0),
          problems: inputData.flatMap(read => [...(read.error ? [read.error] : []), ...read.problems]),
        },
      };
    },
  });

  const file = createStep(deps.fileFinding);

  const closeLoop = createStep({
    id: 'close-the-loop',
    description: 'Records what fileFinding did, and checks the issues whose fix merged 14 days ago.',
    inputSchema: z.array(file.outputSchema as unknown as z.ZodType<FileFindingResult>),
    outputSchema: summarySchema,
    execute: async ({ inputData, getStepResultAsync, getInitData }) => {
      const collected = (await getStepResultAsync(collect)) as z.infer<typeof collectOutputSchema>;
      const scored = (await getStepResultAsync(score)) as z.infer<typeof scoreOutputSchema>;
      const dryRun = isDryRun(deps.settings, getInitData<z.infer<typeof workflowInputSchema>>());
      const problems = [...collected.errors, ...scored.read.problems];

      const filings = inputData.map((result, index) => ({ ...result, fingerprint: scored.filed[index]?.fingerprint ?? '' }));
      for (const [index, result] of inputData.entries()) {
        const filed = scored.filed[index];
        // A limited finding is filed on a later day, so it is not a report.
        if (!filed || result.action === 'limited' || result.wouldDo === 'limited') continue;
        await deps.history.saveReport({
          fingerprint: filed.fingerprint,
          dryRun,
          lastRunAt: new Date(filed.newestRunAt),
          action: result.action === 'dry-run' ? `dry-run: ${result.wouldDo}` : result.action,
          issueNumber: result.issueNumber ?? null,
        });
      }

      const loop = await closeTheLoop(deps, { now: now(), dryRun });
      for (const error of loop.errors) console.warn(`[flaky-e2e] ${error}`);
      const summary: FlakyE2ESummary = {
        dryRun,
        since: collected.since,
        windowStart: scored.windowStart,
        runsListed: collected.listed,
        runAttemptsRead: scored.read.attempts,
        artifactsRead: scored.read.artifacts,
        testsWithRetriesRead: scored.read.tests,
        runsInWindow: scored.runs,
        testsWithRetriesInWindow: scored.testsWithRetries,
        overThreshold: scored.tests,
        filings: filings.map(({ fingerprint, action, wouldDo, issueNumber, message }) => ({ fingerprint, action, wouldDo, issueNumber, message })),
        loopChecks: loop.checks,
        problems: [...problems, ...loop.errors],
      };
      console.info(
        `[flaky-e2e] ${dryRun ? 'Dry run: ' : ''}read ${summary.runAttemptsRead} runs and ${summary.artifactsRead} artifacts. ` +
          `${summary.overThreshold.length} tests are over the threshold, and fileFinding got ${summary.filings.length}. ` +
          `${summary.loopChecks.length} issues had a fix check. ${summary.problems.length} problems.`,
      );
      return summary;
    },
  });

  return createWorkflow({
    id: 'flaky-e2e',
    description: 'The flaky-e2e input of the OpenCRVS factory: finds the flaky E2E tests of opencrvs-core and files each with fileFinding.',
    inputSchema: workflowInputSchema,
    outputSchema: summarySchema,
  })
    .then(collect)
    .map(async ({ inputData }) => inputData.runs)
    .foreach(store, { concurrency: 4 })
    .then(score)
    .map(async ({ inputData }) => inputData.findings)
    .foreach(file)
    .then(closeLoop)
    .commit();
}
