import {
  advanceAll,
  advanceFor,
  defaults,
  messageBroker,
  startWorkers,
  stopWorkers,
  store,
} from "./harness.ts";

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { sql } from "kysely";
import { createWorkflowEngine, defineWorkflow } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";
import { fakeBroker, fakeStore } from "./fakeStore.ts";

/** A step, then a wait for the signal "go". */
const order = defineWorkflow({
  name: "retention-order",
  version: "1",
  async run(ctx) {
    await ctx.step("pack", () => "packed");
    await ctx.waitForSignal("go", { timeoutMs: 60_000 });
    return "sent";
  },
});

/** A workflow with no steps, which finishes the first time it is advanced. */
const other = defineWorkflow({
  name: "retention-other",
  version: "1",
  run: async () => "done",
});

const all = [order, other];
const advance = advanceFor(all);

const HOUR = 3_600_000;

// No worker processes: the tests call the store by hand, and make a run old by
// moving its finished_at into the past.
before(async () => {
  await startWorkers(0);
  await store.syncWorkflows(all);
});
after(() => stopWorkers());

beforeEach(async () => {
  await db.deleteFrom("workflow_runs").execute();
});

/** Starts an order run and takes it to where it waits for its signal. */
async function startWaiting(idempotencyKey?: string) {
  const runId = await store.startRun({ definition: order, idempotencyKey });
  await advanceAll(all);
  const claim = await store.claimStep({
    workerId: "by-hand",
    workflows: all,
    order: "fair",
    defaults,
  });
  assert.ok(claim, "there should be a step to claim");
  await store.completeStep({ claim, output: "packed", claimNext: false, defaults, advance });
  return runId;
}

/** Starts an order run and finishes it, leaving a signal no wait took. */
async function startFinished(idempotencyKey?: string) {
  const runId = await startWaiting(idempotencyKey);
  await store.sendSignal({ runId, name: "go", payload: null });
  await store.sendSignal({ runId, name: "never-asked-for", payload: null });
  await advanceAll(all);
  return runId;
}

/** Makes a run look as if it finished this long ago. */
const finishedAgo = (runId: string, ms: number) =>
  db
    .updateTable("workflow_runs")
    .set({ finished_at: sql<Date>`now() - ${ms} * interval '1 millisecond'` })
    .where("id", "=", runId)
    .where("finished_at", "is not", null)
    .executeTakeFirstOrThrow();

/** How many rows each table has for a run. */
async function rowsOf(runId: string) {
  const count = async (table: "step_runs" | "events" | "signals") =>
    (await db.selectFrom(table).select("id").where("run_id", "=", runId).execute()).length;
  return {
    runs: (await db.selectFrom("workflow_runs").select("id").where("id", "=", runId).execute())
      .length,
    steps: await count("step_runs"),
    events: await count("events"),
    signals: await count("signals"),
  };
}

test("a run that finished longer ago than retentionMs is deleted, with its steps, events and signals", async () => {
  const runId = await startFinished();
  const before = await rowsOf(runId);
  assert.equal(before.runs, 1);
  assert.equal(before.steps, 2);
  assert.ok(before.events > 0);
  assert.equal(before.signals, 1);
  await finishedAgo(runId, 2 * HOUR);

  assert.equal(await store.deleteFinishedRuns({ workflows: all, retentionMs: HOUR }), 1);

  assert.deepEqual(await rowsOf(runId), { runs: 0, steps: 0, events: 0, signals: 0 });
});

test("a run that finished more recently than retentionMs is kept", async () => {
  const old = await startFinished();
  const recent = await startFinished();
  await finishedAgo(old, 2 * HOUR);
  await finishedAgo(recent, HOUR / 2);

  assert.equal(await store.deleteFinishedRuns({ workflows: all, retentionMs: HOUR }), 1);

  assert.equal((await rowsOf(old)).runs, 0);
  assert.equal((await rowsOf(recent)).runs, 1);
});

test("a run that hasn't finished is never deleted, however old it is", async () => {
  const runId = await startWaiting();
  await db
    .updateTable("workflow_runs")
    .set({ created_at: sql<Date>`now() - interval '1 year'` })
    .where("id", "=", runId)
    .execute();

  assert.equal(await store.deleteFinishedRuns({ workflows: all, retentionMs: 1 }), 0);

  assert.equal((await rowsOf(runId)).runs, 1);
});

test("a redriven run isn't deleted for the time it finished before", async () => {
  const runId = await startWaiting();
  await store.cancelRun({ runId });
  await finishedAgo(runId, 2 * HOUR);
  assert.equal(await store.redriveRun({ runId }), true);

  assert.equal(await store.deleteFinishedRuns({ workflows: all, retentionMs: HOUR }), 0);

  assert.equal((await rowsOf(runId)).runs, 1);
});

test("runs of workflows the call isn't given are left alone", async () => {
  const mine = await startFinished();
  const theirs = await store.startRun({ definition: other });
  await advanceAll(all);
  await finishedAgo(mine, 2 * HOUR);
  await finishedAgo(theirs, 2 * HOUR);

  assert.equal(await store.deleteFinishedRuns({ workflows: [order], retentionMs: HOUR }), 1);

  assert.equal((await rowsOf(mine)).runs, 0);
  assert.equal((await rowsOf(theirs)).runs, 1);
  assert.equal(await store.deleteFinishedRuns({ workflows: [], retentionMs: HOUR }), 0);
});

test("a deleted run's idempotency key starts a new run", async () => {
  const first = await startFinished("order-1");
  assert.equal(await store.startRun({ definition: order, idempotencyKey: "order-1" }), first);
  await finishedAgo(first, 2 * HOUR);
  await store.deleteFinishedRuns({ workflows: all, retentionMs: HOUR });

  const second = await store.startRun({ definition: order, idempotencyKey: "order-1" });

  assert.notEqual(second, first);
});

test("an engine rejects a retentionMs that isn't a whole, positive number", () => {
  for (const retentionMs of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () =>
        createWorkflowEngine({
          workflows: all,
          store: fakeStore({ workflow: order.name }).store,
          messageBroker: fakeBroker().messageBroker,
          settings: { timeoutMs: 60_000, retentionMs },
        }),
      { message: "An engine's retentionMs must be a whole, positive number" },
    );
  }
});

/** Runs an orchestrator over a fake store for a few rounds, and returns the retentionMs of each delete it asked for. */
async function retentionsAskedFor(retentionMs?: number) {
  const { store: fake, calls } = fakeStore({ workflow: order.name });
  const engine = createWorkflowEngine({
    workflows: all,
    store: fake,
    messageBroker: fakeBroker().messageBroker,
    settings: { timeoutMs: 60_000, sweepIntervalMs: 5, retentionMs },
  });
  const orchestrator = engine.runOrchestrator();
  await wait(60);
  await engine.close();
  await orchestrator;
  return calls.retentions;
}

test("an orchestrator deletes nothing unless its engine has a retentionMs", async () => {
  assert.deepEqual(await retentionsAskedFor(), []);

  const asked = await retentionsAskedFor(HOUR);
  assert.ok(asked.length > 1, "it asks on every round");
  assert.ok(asked.every((retentionMs) => retentionMs === HOUR));
});

test("an orchestrator with a retentionMs deletes old runs of its workflows", async () => {
  const old = await startFinished();
  const recent = await startFinished();
  await finishedAgo(old, 2 * HOUR);
  const engine = createWorkflowEngine({
    workflows: all,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000, sweepIntervalMs: 20, retentionMs: HOUR },
  });
  const orchestrator = engine.runOrchestrator();
  try {
    const deadline = Date.now() + 5000;
    while ((await rowsOf(old)).runs > 0 && Date.now() < deadline) await wait(20);
    assert.equal((await rowsOf(old)).runs, 0);
    assert.equal((await rowsOf(recent)).runs, 1);
  } finally {
    await engine.close();
    await orchestrator;
  }
});
