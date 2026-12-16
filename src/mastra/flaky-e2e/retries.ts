import { createHash } from 'node:crypto';

import { z } from 'zod';

/**
 * One attempt of a test. The retry reporter of opencrvs-core
 * (packages/testland/e2e/retry-reporter.ts) writes it.
 */
export const retryAttemptSchema = z.object({
  status: z.string(),
  durationMs: z.number().nonnegative(),
  /** The first line of the error, or empty when the attempt passed. */
  error: z.string().default(''),
});
export type RetryAttempt = z.output<typeof retryAttemptSchema>;

/** One test that needed more than one attempt, as retries.json has it. */
export const retryRecordSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().optional(),
  title: z.string().min(1),
  /** `flaky`: the test failed and then passed on a retry. `unexpected`: every attempt failed. */
  outcome: z.string(),
  attempts: z.array(retryAttemptSchema).min(1),
  retryCostMs: z.number().nonnegative().default(0),
  firstError: z.string().default(''),
});
export type RetryRecord = z.output<typeof retryRecordSchema>;

export interface ParsedRetries {
  /** 0 is the bare array that the release lines still write. 1 is `{ schemaVersion: 1, tests }`. */
  schemaVersion: 0 | 1;
  tests: RetryRecord[];
  /** The records that do not have the fields of a test. */
  invalid: number;
}

/** Reads retries.json in schema version 0 or 1. Throws for another format. */
export function parseRetries(text: string): ParsedRetries {
  const content: unknown = JSON.parse(text);
  let schemaVersion: 0 | 1;
  let records: unknown[];
  if (Array.isArray(content)) {
    schemaVersion = 0;
    records = content;
  } else if (isObject(content) && content.schemaVersion === 1 && Array.isArray(content.tests)) {
    schemaVersion = 1;
    records = content.tests;
  } else {
    const version = isObject(content) ? String(content.schemaVersion) : typeof content;
    throw new Error(`retries.json has a format that the flaky-e2e input cannot read (schemaVersion: ${version}).`);
  }
  const tests: RetryRecord[] = [];
  let invalid = 0;
  for (const record of records) {
    const parsed = retryRecordSchema.safeParse(record);
    if (parsed.success) tests.push({ ...parsed.data, file: normalizeTestFile(parsed.data.file) });
    else invalid++;
  }
  return { schemaVersion, tests, invalid };
}

/**
 * The path of the test file from the root of opencrvs-core, such as
 * `packages/testland/e2e/testcases/birth/declaration.spec.ts`. The reporter
 * writes it like that on CI. A run on another machine can write a longer path.
 */
export function normalizeTestFile(file: string): string {
  const path = file.replace(/\\/g, '/');
  const start = path.indexOf('packages/testland/');
  return start > 0 ? path.slice(start) : path;
}

/** The longest fingerprint that fileFinding takes. */
const MAX_FINGERPRINT = 500;

/**
 * The fingerprint of a test: the test file and the title, without the line
 * number, because the line changes when someone edits the file. The issues
 * that the factory filed by hand use the same form.
 */
export function fingerprintOf(file: string, title: string): string {
  const fingerprint = `${normalizeTestFile(file)} › ${title}`;
  if (fingerprint.length <= MAX_FINGERPRINT) return fingerprint;
  const hash = createHash('sha256').update(fingerprint).digest('hex').slice(0, 12);
  return `${fingerprint.slice(0, MAX_FINGERPRINT - 15)}… ${hash}`;
}

/** The title of the test itself, without the titles of its describe blocks. */
export function testName(title: string): string {
  return title.split(' › ').at(-1)!.trim();
}

/** The parts of a stored attempt that decide if it counts. */
export interface Countable {
  outcome: string;
  /** The run tested develop or a release branch, not a pull request. */
  mainline: boolean;
}

/**
 * A pull request can break a test on purpose, so on a pull request run only a
 * flaky result counts: the test failed and then passed. On develop and the
 * release branches a test that failed every attempt also counts.
 */
export function countsAsFlaky(attempt: Countable): boolean {
  return attempt.outcome === 'flaky' || (attempt.mainline && attempt.outcome === 'unexpected');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
