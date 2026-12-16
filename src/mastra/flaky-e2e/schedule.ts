import type { ApiRoute } from '@mastra/core/server';
import { MastraWorker } from '@mastra/core/worker';
import type { FactoryIntegration } from '@mastra/factory';

import { messageOf } from './collect.ts';
import type { InputScheduleStore, ScheduleState } from './store.ts';

/** The worker looks this often if the daily run is due. */
const DEFAULT_INTERVAL_MS = 10 * 60_000;
/** The first look waits until the server has started. */
const FIRST_LOOK_MS = 60_000;
/** A failed run is tried again after an hour, at most this many times on one day. */
export const MAX_ATTEMPTS_PER_DAY = 3;
const RETRY_AFTER_MS = 60 * 60_000;

/** The UTC day of the time, such as `2026-12-16`. */
export function utcDay(time: Date): string {
  return time.toISOString().slice(0, 10);
}

/**
 * The daily run is due when the run hour of the day has come, and the input
 * did not run with success on this UTC day. After a restart the run starts at
 * once when it is due, and it never runs two times with success on one day.
 * A failed run is tried again after an hour, at most MAX_ATTEMPTS_PER_DAY
 * times on one day.
 */
export function isRunDue(state: ScheduleState, now: Date, runHourUtc: number): boolean {
  const today = utcDay(now);
  if (state.lastSuccessDay !== null && state.lastSuccessDay >= today) return false;
  if (now.getUTCHours() < runHourUtc) return false;
  if (state.attemptsDay === today) {
    if (state.attempts >= MAX_ATTEMPTS_PER_DAY) return false;
    if (state.lastAttemptAt && now.getTime() - state.lastAttemptAt.getTime() < RETRY_AFTER_MS) return false;
  }
  return true;
}

export type DailyRunResult = { ok: true; summary: unknown } | { ok: false; error: string };

export interface DailyInputOptions {
  /** The name of the input, such as `flaky-e2e`. */
  input: string;
  /** Runs the input one time, for example its workflow. */
  run: () => Promise<DailyRunResult>;
  schedule: InputScheduleStore;
  runHourUtc: number;
  /** The inputs that are off, by name, or `all` (FACTORY_INPUTS_OFF). */
  off: ReadonlySet<string>;
  intervalMs?: number;
  /** For tests. */
  now?: () => Date;
}

/** What one look of the worker did. */
export type DailyTick = 'off' | 'not-due' | 'claimed-elsewhere' | 'success' | 'failed';

/** One look: runs the input when its daily run is due. */
export function createDailyTick(options: DailyInputOptions): () => Promise<DailyTick> {
  const now = options.now ?? (() => new Date());
  return async () => {
    if (options.off.has('all') || options.off.has(options.input)) return 'off';
    const time = now();
    const state = await options.schedule.schedule(options.input);
    if (!isRunDue(state, time, options.runHourUtc)) return 'not-due';
    const day = utcDay(time);
    // Another process, such as the old server during a deploy, can start the run first.
    if (!(await options.schedule.claimAttempt(options.input, day, state))) return 'claimed-elsewhere';
    console.info(`[${options.input}] The daily run of ${day} starts.`);
    let result: DailyRunResult;
    try {
      result = await options.run();
    } catch (error) {
      result = { ok: false, error: messageOf(error) };
    }
    if (!result.ok) {
      console.error(`[${options.input}] The daily run of ${day} failed: ${result.error}`);
      return 'failed';
    }
    await options.schedule.markSuccess(options.input, day, result.summary);
    console.info(`[${options.input}] The daily run of ${day} is complete.`);
    return 'success';
  };
}

/**
 * Starts an automated input once a day (see isRunDue). The last successful
 * day is in the database, so a restart does not run it again. Factory runs
 * one replica, and the claim in the database stops a second process too.
 */
export class DailyInputIntegration implements FactoryIntegration {
  readonly id: string;
  readonly #options: DailyInputOptions;

  constructor(options: DailyInputOptions) {
    this.id = `${options.input}-schedule`;
    this.#options = options;
  }

  routes(): ApiRoute[] {
    return [];
  }

  workers(): MastraWorker[] {
    return [new DailyInputWorker(this.#options.input, createDailyTick(this.#options), this.#options.intervalMs ?? DEFAULT_INTERVAL_MS)];
  }

  diagnostics(): Record<string, unknown> {
    const { input, runHourUtc, off } = this.#options;
    return { configured: true, input, runHourUtc, off: off.has('all') || off.has(input) };
  }
}

export class DailyInputWorker extends MastraWorker {
  readonly name: string;
  readonly #tick: () => Promise<unknown>;
  readonly #intervalMs: number;
  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(input: string, tick: () => Promise<unknown>, intervalMs: number) {
    super();
    this.name = `${input}-daily`;
    this.#tick = tick;
    this.#intervalMs = intervalMs;
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(FIRST_LOOK_MS);
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#inFlight;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  /** Runs one look. For tests and for the timer. */
  async tick(): Promise<void> {
    try {
      await this.#tick();
    } catch (error) {
      console.warn(`[${this.name}] The look failed: ${messageOf(error)}`);
    }
  }

  #schedule(delayMs: number): void {
    if (!this.#running) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#inFlight = this.tick().finally(() => {
        this.#inFlight = undefined;
        this.#schedule(this.#intervalMs);
      });
    }, delayMs);
    this.#timer.unref?.();
  }
}
