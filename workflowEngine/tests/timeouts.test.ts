import {
  advanceAll,
  advanceFor,
  defaults,
  startWorkers,
  stopWorkers,
  store,
  waitForFinish,
} from "./harness.ts";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createWorkflowEngine, defineWorkflow, type StepFunction } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";
import { fakeBroker, fakeStore } from "./fakeStore.ts";
import { stalling } from "./fixtures/workflows.ts";

// Real workers run the stalling workflow. The tests with a fake store run their
// steps in this process and never touch the database.
before(() => startWorkers(2));
after(() => stopWorkers());

/**
 * Runs a one-step workflow on a worker over a fake store, which hands out one
 * claim with this time limit, and returns what the store saw.
 */
function runOnce({ fn, timeoutMs }: { fn: StepFunction; timeoutMs: number }) {
  const timed = defineWorkflow({
    name: "timed",
    version: "1",
    run: (ctx) => ctx.step("timed", fn),
  });
  const { store: fake, calls } = fakeStore({ workflow: "timed", timeoutMs });
  const engine = createWorkflowEngine({
    workflows: [timed],
    store: fake,
    messageBroker: fakeBroker().messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const worker = engine.runWorker();
  /** Stops the worker and waits for it. */
  const stop = async () => {
    await engine.close();
    await worker;
  };
  return { calls, stop };
}

/** Waits until a condition holds, and throws after the deadline. */
async function until(condition: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Condition not met in time");
    await sleep(5);
  }
}

/** Resolves once the signal aborts. */
const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));

test("an attempt that runs past its time limit fails, as an error that can be retried", async () => {
  const { calls, stop } = runOnce({ timeoutMs: 50, fn: (step) => aborted(step.abortSignal) });
  await until(() => calls.failures.length > 0);
  await stop();
  assert.deepEqual(calls.failures, [{ error: "Timed out after 50ms", final: null }]);
  assert.equal(calls.completed, 0);
});

test("the time limit fires the step's abortSignal", async () => {
  let told = false;
  const { calls, stop } = runOnce({
    timeoutMs: 50,
    async fn(step) {
      await aborted(step.abortSignal);
      told = true;
    },
  });
  await until(() => calls.failures.length > 0 && told);
  await stop();
});

test("a step that finishes in time is not affected", async () => {
  const { calls, stop } = runOnce({ timeoutMs: 1000, fn: () => "done" });
  await until(() => calls.completed > 0);
  const started = Date.now();
  await stop();
  assert.ok(Date.now() - started < 500, "a finished step must not leave its timer pending");
  assert.deepEqual(calls.outputs, ["done"]);
  assert.equal(calls.failures.length, 0);
});

test("what a timed-out step returns later is ignored", async () => {
  const { calls, stop } = runOnce({
    timeoutMs: 50,
    async fn() {
      await sleep(150);
      return "late";
    },
  });
  await sleep(400);
  await stop();
  assert.equal(calls.completed, 0);
  assert.equal(calls.failures.length, 1);
});

test("what a timed-out step throws later doesn't crash the worker", async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const { calls, stop } = runOnce({
      timeoutMs: 50,
      async fn() {
        await sleep(150);
        throw new Error("late failure");
      },
    });
    await sleep(400);
    await stop();
    assert.equal(calls.failures.length, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("a step's own timeoutMs wins over the engine's, and the sticky handoff gets a limit too", async () => {
  // Unknown to the worker processes, so this test can claim it itself.
  const limited = defineWorkflow({
    name: "limited",
    version: "1",
    async run(ctx) {
      await ctx.step("own", () => 1, { timeoutMs: 1234 });
      await ctx.step("default", () => 2);
    },
  });
  await store.syncWorkflows([limited]);
  const runId = await store.startRun({ definition: limited });
  await advanceAll([limited]);

  const claim = await store.claimStep({
    workerId: "test",
    workflows: [limited],
    order: "fair",
    defaults,
  });
  assert.equal(claim?.timeoutMs, 1234);

  const { next } = await store.completeStep({
    claim: claim!,
    output: 1,
    claimNext: true,
    defaults,
    advance: advanceFor([limited]),
  });
  assert.equal(next?.stepName, "default");
  assert.equal(next?.timeoutMs, defaults.timeoutMs);

  const saved = await db
    .selectFrom("step_runs")
    .select(["name", "timeout_ms"])
    .where("run_id", "=", runId)
    .orderBy("position")
    .execute();
  assert.deepEqual(saved, [
    { name: "own", timeout_ms: 1234 },
    { name: "default", timeout_ms: null },
  ]);
  await db.deleteFrom("workflow_runs").where("id", "=", runId).execute();
});

test("an engine can't be created without a whole, positive timeoutMs", () => {
  const { store: fake } = fakeStore({ workflow: "timed" });
  const create = (settings: object) =>
    createWorkflowEngine({
      workflows: [],
      store: fake,
      messageBroker: fakeBroker().messageBroker,
      settings: settings as never,
    });
  for (const settings of [{}, { timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: 1.5 }]) {
    assert.throws(() => create(settings), /needs a whole, positive timeoutMs setting/);
  }
  assert.throws(
    () =>
      createWorkflowEngine({
        workflows: [],
        store: fake,
        messageBroker: fakeBroker().messageBroker,
      } as never),
    /needs a whole, positive timeoutMs setting/,
  );
  assert.doesNotThrow(() => create({ timeoutMs: 1 }));
});

/** Runs the stalling workflow on the real workers, and returns its run, its step and its retries. */
async function stalledRun(hangAttempts: number) {
  const runId = await store.startRun({ definition: stalling, input: { hangAttempts } });
  await waitForFinish([runId]);
  const run = await db
    .selectFrom("workflow_runs")
    .select(["status", "failure_reason", "output"])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  const step = await db
    .selectFrom("step_runs")
    .select(["attempt", "error"])
    .where("run_id", "=", runId)
    .executeTakeFirstOrThrow();
  const retries = await db
    .selectFrom("events")
    .select(["detail"])
    .where("run_id", "=", runId)
    .where("type", "=", "step_retry_scheduled")
    .execute();
  return { run, step, retries };
}

test("a timed-out attempt is retried, and the run carries on", async () => {
  const { run, step, retries } = await stalledRun(1);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, { attempt: 2 });
  assert.equal(step.attempt, 2);
  assert.equal(retries.length, 1);
  assert.equal((retries[0].detail as { error: string }).error, "Timed out after 300ms");
});

test("a step that always times out runs out of attempts", async () => {
  const { run, step } = await stalledRun(99);
  assert.equal(run.status, "failed");
  assert.equal(run.failure_reason, "attempts_exhausted");
  assert.equal(step.error, "Timed out after 300ms");
  assert.equal(step.attempt, 3);
});
