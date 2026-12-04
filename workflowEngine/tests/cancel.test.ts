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
import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "kysely";
import {
  createWorkflowEngine,
  defineWorkflow,
  type Claim,
  type WorkflowDefinition,
} from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";
import { exclusive, pipeline } from "./fixtures/workflows.ts";

interface PairInput {
  group?: string;
}

/**
 * One step, then two asked for together. Runs with a group go one at a time.
 * Unknown to the worker processes, so its runs only move when a test moves them.
 */
const pair = defineWorkflow<PairInput>({
  name: "cancel-pair",
  version: "1",
  concurrency: { key: (input) => input.group ?? null, limit: 1 },
  async run(ctx) {
    await ctx.step("first", () => 1);
    await Promise.all([ctx.step("a", () => "a"), ctx.step("b", () => "b")]);
    return "done";
  },
});
const advance = advanceFor([pair]);

/** An engine with the fixtures and `pair`, to start runs the way an application would. */
const engine = createWorkflowEngine({
  workflows: [pipeline, exclusive, pair],
  store,
  messageBroker,
  settings: { timeoutMs: 60_000 },
});

// Real worker processes run the fixtures, for the tests about races.
before(async () => {
  await startWorkers(4);
  await engine.sync();
});
after(() => stopWorkers());

const startPair = (input: PairInput = {}) => engine.startRun({ workflow: "cancel-pair", input });

/** Runs the code of every marked `pair` run, then claims every ready step, by name. */
async function claimPair(workerId = "by-hand") {
  await advanceAll([pair]);
  const claims: Record<string, Claim> = {};
  for (;;) {
    const claim = await store.claimStep({ workerId, workflows: [pair], order: "fair", defaults });
    if (!claim) return claims;
    claims[claim.stepName] = claim;
  }
}

const succeed = (claim: Claim, output: unknown = null) =>
  store.completeStep({ claim, output, claimNext: false, defaults, advance });

/** A run's row, as the tests check it. */
const runRow = (runId: string) =>
  db
    .selectFrom("workflow_runs")
    .select(["status", "failure_reason", "error", "admitted_at", "advance_at", "finished_at"])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();

/** A run's steps, in the order the workflow asked for them. */
const stepRows = (runId: string) =>
  db
    .selectFrom("step_runs")
    .select(["name", "status", "failure_reason", "error", "output"])
    .where("run_id", "=", runId)
    .orderBy("position")
    .execute();

/** The types of a run's events, in order. */
async function eventTypes(runId: string) {
  const events = await db
    .selectFrom("events")
    .select("type")
    .where("run_id", "=", runId)
    .orderBy("id")
    .execute();
  return events.map((e) => e.type);
}

test("cancelling a run nobody has started leaves it cancelled, with no steps", async () => {
  const runId = await startPair();
  assert.equal(await store.cancelRun({ runId }), true);

  const run = await runRow(runId);
  assert.equal(run.status, "cancelled");
  assert.equal(run.failure_reason, null, "a cancel isn't a failure");
  assert.notEqual(run.finished_at, null);
  assert.equal(run.advance_at, null, "its code is never run");
  assert.deepEqual(await eventTypes(runId), ["run_queued", "run_cancelled"]);

  assert.equal(await store.advanceRun({ workflows: [pair], advance }), false);
  assert.deepEqual(await stepRows(runId), []);
});

test("cancelling a run cuts off its running step and skips the ones not started", async () => {
  const runId = await startPair();
  await succeed((await claimPair()).first, 1);
  // "a" is claimed and running, "b" is still ready.
  await advanceAll([pair]);
  const running = await store.claimStep({
    workerId: "by-hand",
    workflows: [pair],
    order: "fair",
    defaults,
  });
  assert.ok(running);
  const other = running.stepName === "a" ? "b" : "a";

  assert.equal(await store.cancelRun({ runId }), true);

  assert.equal((await runRow(runId)).status, "cancelled");
  const steps = Object.fromEntries((await stepRows(runId)).map((step) => [step.name, step]));
  assert.equal(steps.first.status, "succeeded");
  assert.deepEqual(
    {
      status: steps[running.stepName].status,
      reason: steps[running.stepName].failure_reason,
      error: steps[running.stepName].error,
    },
    { status: "failed", reason: "cancelled", error: "Its run was cancelled" },
  );
  assert.deepEqual(
    { status: steps[other].status, reason: steps[other].failure_reason },
    { status: "skipped", reason: null },
  );
  assert.deepEqual((await eventTypes(runId)).slice(-3).sort(), [
    "run_cancelled",
    "step_failed",
    "step_skipped",
  ]);

  // The worker that held the running step can't renew, finish or fail it.
  assert.equal(await store.extendLease(running), false);
  assert.equal((await succeed(running, "late")).completed, false);
  const failed = await store.failStep({
    claim: running,
    error: "late",
    final: null,
    defaults,
    advance,
  });
  assert.equal(failed.recorded, false);
  assert.equal((await runRow(runId)).status, "cancelled");
  assert.equal(
    (await stepRows(runId)).find((step) => step.name === running.stepName)?.output,
    null,
  );
});

test("a run that has finished, or doesn't exist, can't be cancelled", async () => {
  const cancelled = await startPair();
  assert.equal(await store.cancelRun({ runId: cancelled }), true);
  assert.equal(await store.cancelRun({ runId: cancelled }), false, "not twice");

  const done = await engine.startRun({ workflow: "pipeline" });
  await waitForFinish([done]);
  assert.equal(await store.cancelRun({ runId: done }), false);
  assert.equal((await runRow(done)).status, "succeeded");

  assert.equal(await store.cancelRun({ runId: "00000000-0000-0000-0000-000000000000" }), false);
});

test("a cancelled run hands its group's slot to the next waiting run", async () => {
  const holder = await startPair({ group: "handover" });
  const waiting = await startPair({ group: "handover" });
  assert.equal((await runRow(waiting)).admitted_at, null);

  assert.equal(await store.cancelRun({ runId: holder }), true);

  const admitted = await runRow(waiting);
  assert.notEqual(admitted.admitted_at, null);
  assert.notEqual(admitted.advance_at, null);
  assert.equal(await store.cancelRun({ runId: waiting }), true);
});

test("a run cancelled while it waits for a slot never gets one", async () => {
  const holder = await startPair({ group: "skipped-over" });
  const cancelled = await startPair({ group: "skipped-over" });
  const next = await startPair({ group: "skipped-over" });

  assert.equal(await store.cancelRun({ runId: cancelled }), true);
  assert.deepEqual(await eventTypes(cancelled), ["run_queued", "run_waiting", "run_cancelled"]);
  assert.equal((await runRow(next)).admitted_at, null, "the holder still has the slot");

  assert.equal(await store.cancelRun({ runId: holder }), true);
  assert.equal((await runRow(cancelled)).admitted_at, null);
  assert.notEqual((await runRow(next)).admitted_at, null);
  assert.equal(await store.cancelRun({ runId: next }), true);
});

test("a cancelled run can be redriven, and carries on from the steps that succeeded", async () => {
  const runId = await startPair();
  await succeed((await claimPair()).first, 1);
  await claimPair();
  assert.equal(await store.cancelRun({ runId }), true);

  assert.equal(await store.redriveRun({ runId }), true);
  const redriven = await runRow(runId);
  assert.equal(redriven.status, "queued");
  assert.equal(redriven.finished_at, null);
  assert.deepEqual(
    (await stepRows(runId)).map((step) => step.name),
    ["first"],
  );

  const { a, b } = await claimPair();
  await succeed(a, "a");
  await succeed(b, "b");
  assert.equal((await runRow(runId)).status, "succeeded");
});

/** Runs a worker for these workflows in this process, on the shared store. */
function workerFor(definitions: WorkflowDefinition[]) {
  const inProcess = createWorkflowEngine({
    workflows: definitions,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const worker = inProcess.runWorker({ workerId: "cancel-worker" });
  /** Stops the worker and waits for it. */
  const stop = async () => {
    await inProcess.close();
    await worker;
  };
  return { stop };
}

test("a worker running a step of a cancelled run is told at its next heartbeat", async () => {
  let started = () => {};
  const running = new Promise<void>((resolve) => (started = resolve));
  let signal: AbortSignal | undefined;
  const held = defineWorkflow({
    name: "cancel-held",
    version: "1",
    run: (ctx) =>
      ctx.step(
        "hold",
        (step) => {
          signal = step.abortSignal;
          started();
          // Ends when the step is told to stop.
          return new Promise<string>((resolve) =>
            step.abortSignal.addEventListener("abort", () => resolve("stopped early")),
          );
        },
        // A short lease, so the worker asks often whether the step is still its own.
        { leaseMs: 150 },
      ),
  });
  await store.syncWorkflows([held]);
  const runId = await store.startRun({ definition: held });
  const { stop } = workerFor([held]);
  try {
    await running;
    assert.equal(await store.cancelRun({ runId }), true);
    assert.equal((await runRow(runId)).status, "cancelled", "the run is over at once");

    await sleep(300);
    assert.equal(signal?.aborted, true);
    const [step] = await stepRows(runId);
    assert.deepEqual(
      { status: step.status, reason: step.failure_reason, output: step.output },
      { status: "failed", reason: "cancelled", output: null },
      "what the step returned after being told is refused",
    );
  } finally {
    await stop();
  }
});

/** How many deadlocks Postgres has detected in this database so far. */
async function deadlocks() {
  const { rows } = await sql<{ deadlocks: string }>`
    SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()
  `.execute(db);
  return Number(rows[0].deadlocks);
}

/** Opens the pool's connections, so what follows really happens side by side. */
const warmPool = () =>
  Promise.all(Array.from({ length: 10 }, () => sql`SELECT pg_sleep(0.05)`.execute(db)));

test("runs cancelled while workers are starting them all end, with no deadlock", async () => {
  await warmPool();
  const before = await deadlocks();
  const runIds = await Promise.all(
    Array.from({ length: 40 }, () => engine.startRun({ workflow: "pipeline" })),
  );
  const cancels = await Promise.all(runIds.map((runId) => store.cancelRun({ runId })));
  await waitForFinish(runIds);

  const runs = await db
    .selectFrom("workflow_runs")
    .select(["id", "status"])
    .where("id", "in", runIds)
    .execute();
  for (const [i, runId] of runIds.entries()) {
    const status = runs.find((run) => run.id === runId)?.status;
    assert.equal(status, cancels[i] ? "cancelled" : "succeeded");
  }
  const open = await db
    .selectFrom("step_runs")
    .select("id")
    .where("run_id", "in", runIds)
    .where("status", "in", ["ready", "running"])
    .execute();
  assert.equal(open.length, 0, "no step of a finished run is left open");
  // Postgres reports the counter a moment after the fact.
  await sleep(600);
  assert.equal(await deadlocks(), before);
});

test("a waiting run cancelled just as its group's slot comes free is never started, with no deadlock", async () => {
  await warmPool();
  const before = await deadlocks();
  // In each group one run holds the slot and one waits for it.
  const groups = await Promise.all(
    Array.from({ length: 40 }, async (_, i) => {
      const holder = await startPair({ group: `cancel-race-${i}` });
      const waiting = await startPair({ group: `cancel-race-${i}` });
      return { holder, waiting };
    }),
  );
  // Cancelling the holder gives its slot away at the moment the waiting run is cancelled.
  await Promise.all(
    groups.flatMap(({ holder, waiting }) => [
      store.cancelRun({ runId: holder }),
      store.cancelRun({ runId: waiting }),
    ]),
  );

  for (const { waiting } of groups) {
    const run = await runRow(waiting);
    assert.equal(run.status, "cancelled");
    assert.equal(run.advance_at, null, "a cancelled run must not be marked for a worker");
    // It may have been given the slot first and cancelled after, never the other way round.
    const types = await eventTypes(waiting);
    assert.equal(types.at(-1), "run_cancelled");
  }
  await sleep(600);
  assert.equal(await deadlocks(), before);
});
