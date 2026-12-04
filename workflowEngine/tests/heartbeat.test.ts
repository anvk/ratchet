// Uses a fake store, so these need no database.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createWorkflowEngine, defineWorkflow } from "../src/index.ts";
import { fakeBroker, fakeStore } from "./fakeStore.ts";

/**
 * Starts an engine whose one step runs until the returned release function is
 * called, on a lease of 30ms unless given another, so its worker sends a
 * heartbeat every 10ms. `tell` delivers a message to the worker. The fake
 * store's run is called "run".
 */
async function engineWithLeasedStep({ leaseMs = 30 } = {}) {
  const { store, calls } = fakeStore({ workflow: "leased", leaseMs });
  const { messageBroker, tell } = fakeBroker();
  let started: (signal: AbortSignal) => void = () => {};
  let release = () => {};
  const stepStarted = new Promise<AbortSignal>((resolve) => (started = resolve));
  const stepReleased = new Promise<void>((resolve) => (release = resolve));

  const leased = defineWorkflow({
    name: "leased",
    version: "1",
    run: (ctx) =>
      ctx.step("leased", async (step) => {
        started(step.abortSignal);
        await stepReleased;
        return step.attempt;
      }),
  });

  const engine = createWorkflowEngine({
    workflows: [leased],
    store,
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const worker = engine.runWorker({ workerId: "worker" });
  const signal = await stepStarted;
  /** Lets the step finish and stops the engine. */
  const finish = async () => {
    release();
    await engine.close();
    await worker;
  };
  return { calls, signal, tell, finish };
}

test("a worker sends heartbeats while its step runs, and stops when the step ends", async () => {
  const { calls, signal, finish } = await engineWithLeasedStep();

  await sleep(100);
  assert.ok(calls.heartbeats >= 3, `expected several heartbeats, got ${calls.heartbeats}`);
  assert.equal(signal.aborted, false);

  await finish();
  assert.deepEqual(calls.outputs, [1], "the step is given its attempt number");
  const sent = calls.heartbeats;
  await sleep(60);
  assert.equal(calls.heartbeats, sent, "no heartbeat should be sent for a finished step");
});

test("a step is told when a heartbeat finds it is no longer its worker's", async () => {
  const { calls, signal, finish } = await engineWithLeasedStep();

  calls.owned = false;
  await sleep(60);
  assert.equal(signal.aborted, true);
  const sent = calls.heartbeats;
  await sleep(60);
  assert.equal(calls.heartbeats, sent, "heartbeats stop once the step is lost");

  await finish();
});

test("a worker told its step's run was cancelled sends a heartbeat at once", async () => {
  // A heartbeat every 20 seconds: none is due during this test.
  const { calls, signal, tell, finish } = await engineWithLeasedStep({ leaseMs: 60_000 });
  await sleep(30);
  assert.equal(calls.heartbeats, 0);

  // The store decides, not the message: the step is still this worker's.
  tell({ type: "run_cancelled", runId: "run" });
  await sleep(10);
  assert.equal(calls.heartbeats, 1);
  assert.equal(signal.aborted, false);

  calls.owned = false;
  tell({ type: "run_cancelled", runId: "run" });
  await sleep(10);
  assert.equal(calls.heartbeats, 2);
  assert.equal(signal.aborted, true, "the step is told through its abortSignal");

  await finish();
});

test("a worker ignores other messages while its step runs", async () => {
  const { calls, signal, tell, finish } = await engineWithLeasedStep({ leaseMs: 60_000 });
  calls.owned = false;

  tell({ type: "run_cancelled", runId: "another-run" });
  tell({ type: "work_ready" });
  await sleep(30);
  assert.equal(calls.heartbeats, 0);
  assert.equal(signal.aborted, false);

  await finish();
});

test("a worker told about a cancel after its step ended sends no heartbeat", async () => {
  const { calls, tell, finish } = await engineWithLeasedStep({ leaseMs: 60_000 });
  await finish();

  tell({ type: "run_cancelled", runId: "run" });
  await sleep(10);
  assert.equal(calls.heartbeats, 0);
});
