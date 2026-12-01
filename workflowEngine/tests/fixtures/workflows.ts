import { setTimeout as sleep } from "node:timers/promises";
import { defineWorkflow } from "../../src/index.ts";

interface PipelineInput {
  /** Name of the step that should throw. */
  failAt?: string;
}

/** Three steps, each adding one to the previous step's output. */
export const pipeline = defineWorkflow<PipelineInput>({
  name: "pipeline",
  version: "1",
  async run(ctx) {
    /** A step that fails if input.failAt names it, and otherwise adds one to `to`. */
    const add = (name: string, to: number) =>
      ctx.step(name, (step) => {
        if (ctx.input.failAt === name) throw new Error(`${name} failed`);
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

/** The workflows the test workers know. */
export const workflows = [pipeline, slow];
