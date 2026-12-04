import {
  advanceAll,
  advanceFor,
  defaults,
  messageBroker,
  startWorkers,
  stopWorkers,
  store,
  waitForFinish,
} from "./harness.ts";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  createWorkflowEngine,
  defineWorkflow,
  type Claim,
  type WorkflowDefinition,
} from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";
import { flaky } from "./fixtures/workflows.ts";

// Real worker processes run the fixtures. Tests with workflows of their own
// run a worker in this process, or call the store by hand.
before(() => startWorkers(3));
after(() => stopWorkers());

/** A run's status, error and failure reason. */
const runRow = (runId: string) =>
  db
    .selectFrom("workflow_runs")
    .select(["status", "error", "failure_reason", "finished_at", "output"])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();

/** A run's steps, in the order the workflow asked for them. */
const stepRows = (runId: string) =>
  db
    .selectFrom("step_runs")
    .select(["id", "name", "status", "attempt", "output"])
    .where("run_id", "=", runId)
    .orderBy("position")
    .execute();

/** How many of a run's events have this type, for one step if given. */
async function countEvents(runId: string, type: string, stepName?: string) {
  let query = db
    .selectFrom("events")
    .select("id")
    .where("run_id", "=", runId)
    .where("type", "=", type);
  if (stepName) query = query.where("step_name", "=", stepName);
  return (await query.execute()).length;
}

/**
 * Claims every ready step of these workflows by hand, and returns the claims by
 * step name. Steps asked for together are claimed in no particular order.
 */
async function claimAll(definitions: WorkflowDefinition[], workerId: string) {
  const claims: Record<string, Claim> = {};
  for (;;) {
    const claim = await store.claimStep({
      workerId,
      workflows: definitions,
      order: "fair",
      defaults,
    });
    if (!claim) return claims;
    claims[claim.stepName] = claim;
  }
}

/** Runs a worker for these workflows in this process until the run finishes. */
async function workUntilFinished(definitions: WorkflowDefinition[], runId: string) {
  const engine = createWorkflowEngine({
    workflows: definitions,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000, backoffMs: 10 },
  });
  const worker = engine.runWorker({ workerId: "redrive-worker" });
  try {
    await waitForFinish([runId], 10_000);
  } finally {
    await engine.close();
    await worker;
  }
}

test("redriving a run that ran out of attempts resumes it from the failed step", async () => {
  let vendorDown = true;
  const order = defineWorkflow({
    name: "redrive-order",
    version: "1",
    async run(ctx) {
      await ctx.step("prepare", () => ({ prepared: true }));
      const called = await ctx.step(
        "call",
        (step) => {
          if (vendorDown) throw new Error(`Timed out on attempt ${step.attempt}`);
          return { attempt: step.attempt };
        },
        { maxAttempts: 3 },
      );
      await ctx.step("after", () => null);
      return called;
    },
  });
  await store.syncWorkflows([order]);
  const runId = await store.startRun({ definition: order });
  await workUntilFinished([order], runId);
  const failed = await runRow(runId);
  assert.equal(failed.failure_reason, "attempts_exhausted");
  assert.equal(failed.error, "Timed out on attempt 3");
  const [prepareBefore] = await stepRows(runId);

  // The vendor is back.
  vendorDown = false;
  assert.equal(await store.redriveRun({ runId }), true);
  await workUntilFinished([order], runId);

  const run = await runRow(runId);
  assert.equal(run.status, "succeeded");
  assert.equal(run.failure_reason, null);
  assert.equal(run.error, null);
  const steps = await stepRows(runId);
  assert.deepEqual(
    steps.map(({ name, status }) => ({ name, status })),
    [
      { name: "prepare", status: "succeeded" },
      { name: "call", status: "succeeded" },
      { name: "after", status: "succeeded" },
    ],
  );
  assert.equal(steps[0].id, prepareBefore.id, "the step that succeeded is kept as it was");
  assert.equal(await countEvents(runId, "step_claimed", "prepare"), 1, "and doesn't run again");
  // A new step, so its attempts start again from 1.
  assert.deepEqual(run.output, { attempt: 1 });
  assert.equal(await countEvents(runId, "step_claimed", "call"), 4, "the history keeps all four");
  assert.equal(await countEvents(runId, "run_redriven"), 1);
});

test("a redriven run is queued again, with only its succeeded steps, until a worker takes it up", async () => {
  // Unknown to the worker processes, so nothing takes it up before the test looks.
  const stuck = defineWorkflow({
    name: "redrive-stuck",
    version: "1",
    async run(ctx) {
      await ctx.step("first", () => 1);
      await Promise.all([
        ctx.step("fails", () => null, { maxAttempts: 1 }),
        ctx.step("beside", () => null),
      ]);
    },
  });
  await store.syncWorkflows([stuck]);
  const runId = await store.startRun({ definition: stuck });
  const advance = advanceFor([stuck]);
  await advanceAll([stuck]);
  const { first } = await claimAll([stuck], "by-hand");
  await store.completeStep({ claim: first, output: 1, claimNext: false, defaults, advance });
  // "fails" fails for good while "beside" is still running, so that one is cancelled.
  const { fails } = await claimAll([stuck], "by-hand");
  await store.failStep({ claim: fails, error: "Down", final: null, defaults, advance });
  assert.deepEqual(
    (await stepRows(runId)).map(({ name, status }) => ({ name, status })),
    [
      { name: "first", status: "succeeded" },
      { name: "fails", status: "failed" },
      { name: "beside", status: "failed" },
    ],
  );

  assert.equal(await store.redriveRun({ runId }), true);

  const run = await runRow(runId);
  assert.equal(run.status, "queued");
  assert.equal(run.finished_at, null);
  assert.deepEqual(
    (await stepRows(runId)).map(({ name, status }) => ({ name, status })),
    [{ name: "first", status: "succeeded" }],
    "the failed and the cancelled step are gone until the workflow asks again",
  );

  // The workflow's code runs again and asks for both afresh.
  await advanceAll([stuck]);
  assert.deepEqual(
    (await stepRows(runId)).map(({ name, status, attempt }) => ({ name, status, attempt })),
    [
      { name: "first", status: "succeeded", attempt: 1 },
      { name: "fails", status: "ready", attempt: 0 },
      { name: "beside", status: "ready", attempt: 0 },
    ],
  );
  assert.equal((await runRow(runId)).status, "running");
  await db.deleteFrom("workflow_runs").where("id", "=", runId).execute();
});

test("a run that failed on a decision, or didn't fail, can't be redriven", async () => {
  const declined = await store.startRun({ definition: flaky, input: { final: true } });
  const fine = await store.startRun({ definition: flaky, input: {} });
  await waitForFinish([declined, fine]);
  const stepsBefore = await stepRows(declined);

  assert.equal(await store.redriveRun({ runId: declined }), false);
  assert.equal(await store.redriveRun({ runId: fine }), false);
  assert.equal(await store.redriveRun({ runId: "00000000-0000-0000-0000-000000000000" }), false);

  assert.equal((await runRow(declined)).status, "failed");
  assert.deepEqual(await stepRows(declined), stepsBefore, "nothing changes");
  assert.equal(await countEvents(declined, "run_redriven"), 0);
});

test("a worker still holding a step from before a redrive can't renew, finish or fail it", async () => {
  const held = defineWorkflow({
    name: "redrive-held",
    version: "1",
    async run(ctx) {
      // Asked for together; the run fails on one while the other is still running.
      await Promise.all([
        ctx.step("fails", () => null, { maxAttempts: 1 }),
        ctx.step("slow", () => "fresh"),
      ]);
    },
  });
  await store.syncWorkflows([held]);
  const runId = await store.startRun({ definition: held });
  const advance = advanceFor([held]);
  await advanceAll([held]);
  const { fails, slow } = await claimAll([held], "old");
  await store.failStep({ claim: fails, error: "Down", final: null, defaults, advance });
  assert.equal((await runRow(runId)).status, "failed");

  assert.equal(await store.redriveRun({ runId }), true);
  await advanceAll([held]);

  // The old worker comes back with its attempt at "slow".
  assert.equal(await store.extendLease(slow), false);
  const late = await store.completeStep({
    claim: slow,
    output: "stale",
    claimNext: false,
    defaults,
    advance,
  });
  assert.equal(late.completed, false);
  const failed = await store.failStep({ claim: slow, error: "x", final: null, defaults, advance });
  assert.equal(failed.recorded, false);
  const now = (await stepRows(runId)).find((step) => step.name === "slow");
  assert.deepEqual({ status: now?.status, output: now?.output }, { status: "ready", output: null });
  await db.deleteFrom("workflow_runs").where("id", "=", runId).execute();
});

test("a run that failed on a mistake in its code carries on once the code is fixed", async () => {
  let broken = true;
  const buggy = defineWorkflow({
    name: "redrive-buggy",
    version: "1",
    async run(ctx) {
      const value = await ctx.step("load", () => 20);
      if (broken) throw new TypeError("value.total is not a function");
      return ctx.step("double", () => value * 2);
    },
  });
  await store.syncWorkflows([buggy]);
  const runId = await store.startRun({ definition: buggy });
  await workUntilFinished([buggy], runId);
  assert.equal((await runRow(runId)).failure_reason, "workflow_error");

  // The code is fixed (same version: runs in progress can carry on with it).
  broken = false;
  assert.equal(await store.redriveRun({ runId }), true);
  await workUntilFinished([buggy], runId);

  const run = await runRow(runId);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, 40);
  assert.equal(await countEvents(runId, "step_claimed", "load"), 1, "load doesn't run again");
});
