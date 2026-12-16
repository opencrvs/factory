import type { FlakyE2ESettings } from './workflow.ts';

export const FLAKY_E2E_DEFAULTS: FlakyE2ESettings = { dryRun: true, runHourUtc: 4, threshold: 3, windowDays: 7 };

/**
 * Reads the settings of the flaky-e2e input. A value that is not correct
 * stops the start, so that a typo cannot turn off the dry run.
 */
export function parseFlakyE2ESettings(env: Record<string, string | undefined>): FlakyE2ESettings {
  return {
    dryRun: parseDryRun(env.FLAKY_E2E_DRY_RUN),
    runHourUtc: wholeNumber(env, 'FLAKY_E2E_RUN_HOUR', FLAKY_E2E_DEFAULTS.runHourUtc, 0, 23),
    threshold: wholeNumber(env, 'FLAKY_E2E_THRESHOLD', FLAKY_E2E_DEFAULTS.threshold, 1, 1000),
    windowDays: wholeNumber(env, 'FLAKY_E2E_WINDOW_DAYS', FLAKY_E2E_DEFAULTS.windowDays, 1, 60),
  };
}

function parseDryRun(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value || value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`FLAKY_E2E_DRY_RUN must be true or false, not "${raw}".`);
}

function wholeNumber(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}, not "${raw}".`);
  return value;
}
