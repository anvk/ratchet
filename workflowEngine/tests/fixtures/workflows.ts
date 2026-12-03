import { setTimeout as sleep } from "node:timers/promises";
import { defineWorkflow, NonRetryableError } from "../../src/index.ts";

interface PipelineInput {
  /** Name of the step that should throw. */
  failAt?: string;
}

/** Three steps, each adding one to the previous step's output. */
export const pipeline = defineWorkflow<PipelineInput>({
  name: "pipeline",
  version: "1",
  async run(ctx) {
    /** A step that fails for good if input.failAt names it, and otherwise adds one to `to`. */
    const add = (name: string, to: number) =>
      ctx.step(name, (step) => {
        if (ctx.input.failAt === name) throw new NonRetryableError(`${name} failed`);
        return { total: to + 1, idempotencyKey: step.idempotencyKey };
      });
    const first = await add("first", 0);
    const second = await add("second", first.total);
    return add("third", second.total);
  },
});

interface SlowInput {
  /** How long the first attempt waits, without blocking the event loop. */
  waitMs?: number;
  /** How long the first attempt blocks the event loop, so no heartbeat can run. */
  blockMs?: number;
}

/**
 * A step with a short lease whose first attempt is slow, in one of two ways.
 * Later attempts finish at once, so a test can tell which attempt won.
 */
export const slow = defineWorkflow<SlowInput>({
  name: "slow",
  version: "1",
  async run(ctx) {
    await ctx.step(
      "work",
      async (step) => {
        if (step.attempt === 1) {
          if (ctx.input.waitMs) await sleep(ctx.input.waitMs);
          if (ctx.input.blockMs) {
            const until = Date.now() + ctx.input.blockMs;
            while (Date.now() < until) {
              // Busy, so timers (and heartbeats) can't fire.
            }
          }
        }
        return { attempt: step.attempt, leaseLost: step.abortSignal.aborted };
      },
      { leaseMs: 300 },
    );
    await ctx.step("done", () => null);
  },
});

interface FlakyInput {
  /** How many attempts fail before one succeeds. */
  failures?: number;
  /** Fail with a NonRetryableError instead, which shouldn't be retried. */
  final?: boolean;
}

/** A step that fails its first few attempts, with quick retries, between two plain steps. */
export const flaky = defineWorkflow<FlakyInput>({
  name: "flaky",
  version: "1",
  async run(ctx) {
    await ctx.step("prepare", () => ({ prepared: true }));
    await ctx.step(
      "call",
      (step) => {
        if (ctx.input.final) throw new NonRetryableError("Declined");
        if (step.attempt <= (ctx.input.failures ?? 0)) {
          throw new Error(`Timed out on attempt ${step.attempt}`);
        }
        return { attempt: step.attempt };
      },
      { maxAttempts: 4, backoffMs: 50 },
    );
    await ctx.step("after", () => null);
  },
});

/** A step that blocks its worker past its lease on every attempt, like one that keeps crashing it. */
export const doomed = defineWorkflow({
  name: "doomed",
  version: "1",
  async run(ctx) {
    await ctx.step(
      "hog",
      () => {
        const until = Date.now() + 700;
        while (Date.now() < until) {
          // Busy, so no heartbeat can run.
        }
        return null;
      },
      { leaseMs: 200, maxAttempts: 2 },
    );
  },
});

interface GroupInput {
  /** The run's concurrency group. Without one it is in no group. */
  group?: string;
  /** How long the step takes. */
  ms?: number;
}

/** A one-step workflow whose runs are grouped by input.group, `limit` at a time. */
const grouped = ({ name, limit }: { name: string; limit: number }) =>
  defineWorkflow<GroupInput>({
    name,
    version: "1",
    concurrency: { key: (input) => input.group ?? null, limit },
    async run(ctx) {
      await ctx.step("work", async () => {
        if (ctx.input.ms) await sleep(ctx.input.ms);
        return null;
      });
    },
  });

/** Runs of one group go one at a time. */
export const exclusive = grouped({ name: "exclusive", limit: 1 });

/** Runs of one group go two at a time. */
export const paired = grouped({ name: "paired", limit: 2 });

interface StallingInput {
  /** How many attempts hang until they are timed out before one answers. */
  hangAttempts?: number;
}

/** One step with a time limit, whose first attempts can hang until they are timed out. */
export const stalling = defineWorkflow<StallingInput>({
  name: "stalling",
  version: "1",
  async run(ctx) {
    return ctx.step(
      "call",
      async (step) => {
        if (step.attempt <= (ctx.input.hangAttempts ?? 0)) {
          // Never answers. The longest delay a timer accepts; aborting rejects it.
          await sleep(2 ** 31 - 1, undefined, { signal: step.abortSignal });
        }
        return { attempt: step.attempt };
      },
      { timeoutMs: 300, maxAttempts: 3, backoffMs: 20 },
    );
  },
});

/** One quick step returning its input, for the schedule tests to start on a schedule. */
export const scheduled = defineWorkflow<{ from?: string }>({
  name: "scheduled",
  version: "1",
  run: (ctx) => ctx.step("only", () => ctx.input),
});

interface ScheduledExclusiveInput {
  /** How long the step takes. */
  ms?: number;
}

/** A workflow for the schedule tests whose runs go one at a time. */
export const scheduledExclusive = defineWorkflow<ScheduledExclusiveInput>({
  name: "scheduled-exclusive",
  version: "1",
  concurrency: { key: () => "scheduled-exclusive", limit: 1 },
  run: (ctx) =>
    ctx.step("only", async () => {
      await sleep(ctx.input.ms ?? 50);
      return { done: true };
    }),
});

/**
 * Workflows the schedule tests create schedules for, kept apart from `workflows`
 * so an orchestrator built from the default list never fires them. Workers and
 * the harness load both.
 */
export const scheduledWorkflows = [scheduled, scheduledExclusive];

/** The workflows the test workers know, beside the scheduled ones. */
export const workflows = [pipeline, slow, flaky, doomed, exclusive, paired, stalling];
