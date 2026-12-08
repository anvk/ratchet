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
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { sql } from "kysely";
import { createWorkflowEngine, defineWorkflow, type Claim } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";

interface NapInput {
  ms: number;
}

/** A step, a sleep of the input's length, and a step. */
const nap = defineWorkflow<NapInput>({
  name: "sleeps-nap",
  version: "1",
  async run(ctx) {
    await ctx.step("before", () => "b");
    await ctx.sleep("pause", ctx.input.ms);
    return ctx.step("after", () => "a");
  },
});

/** A sleep and a step asked for together. */
const beside = defineWorkflow<NapInput>({
  name: "sleeps-beside",
  version: "1",
  async run(ctx) {
    await Promise.all([ctx.sleep("pause", ctx.input.ms), ctx.step("work", () => "w")]);
    return "both";
  },
});

/** Two sleeps asked for together, the second one shorter. */
const two = defineWorkflow({
  name: "sleeps-two",
  version: "1",
  async run(ctx) {
    await Promise.all([ctx.sleep("long", 60_000), ctx.sleep("short", 30_000)]);
  },
});

const all = [nap, beside, two];
const advance = advanceFor(all);

// No worker processes. Most tests call the store by hand, and move a sleep's
// time into the past instead of waiting for it.
before(async () => {
  await startWorkers(0);
});
after(() => stopWorkers());

beforeEach(async () => {
  await db.deleteFrom("workflow_runs").execute();
  await db.deleteFrom("outbox").execute();
});

/** A run's status and output, and how far ahead it is marked, to the second. */
const runRow = (runId: string) =>
  db
    .selectFrom("workflow_runs")
    .select([
      "status",
      "output",
      sql<number | null>`round(extract(epoch from advance_at - now()))::int`.as("dueInS"),
    ])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();

/** A run's steps and sleeps, in the order the workflow asked for them. */
const rows = (runId: string) =>
  db
    .selectFrom("step_runs")
    .select(["name", "kind", "status"])
    .where("run_id", "=", runId)
    .orderBy("position")
    .execute();

/** The types of a run's events about one name, oldest first. */
const eventsFor = async (runId: string, name: string) =>
  (
    await db
      .selectFrom("events")
      .select("type")
      .where("run_id", "=", runId)
      .where("step_name", "=", name)
      .orderBy("id")
      .execute()
  ).map((event) => event.type);

/** Claims the one ready step there is. */
async function claim(): Promise<Claim> {
  const claimed = await store.claimStep({
    workerId: "by-hand",
    workflows: all,
    order: "fair",
    defaults,
  });
  assert.ok(claimed, "there should be a step to claim");
  return claimed;
}

const finish = (claimed: Claim) =>
  store.completeStep({ claim: claimed, output: 1, claimNext: false, defaults, advance });

/** Makes a sleep's time pass: moves it, and its run's mark, a second into the past. */
async function passTime(runId: string, name: string) {
  await db
    .updateTable("step_runs")
    .set({ ready_at: sql<Date>`now() - interval '1 second'` })
    .where("run_id", "=", runId)
    .where("name", "=", name)
    .execute();
  await db
    .updateTable("workflow_runs")
    .set({
      advance_at: sql<Date>`(SELECT min(ready_at) FROM ratchet.step_runs WHERE run_id = ${runId} AND status = 'sleeping')`,
    })
    .where("id", "=", runId)
    .execute();
}

/** Starts a nap run and takes it to where it is sleeping. */
async function startSleeping(ms = 60_000) {
  const runId = await store.startRun({ definition: nap, input: { ms } });
  await advanceAll(all);
  await finish(await claim());
  return runId;
}

test("a run that asks for a sleep is saved as sleeping, and marked for when the sleep is over", async () => {
  const runId = await startSleeping(60_000);

  assert.deepEqual(await rows(runId), [
    { name: "before", kind: "step", status: "succeeded" },
    { name: "pause", kind: "sleep", status: "sleeping" },
  ]);
  const run = await runRow(runId);
  assert.equal(run.status, "running");
  assert.equal(run.dueInS, 60);
  assert.deepEqual(await eventsFor(runId, "pause"), ["sleep_started"]);

  const { rows: same } = await sql<{ same: boolean }>`
    SELECT r.advance_at = sr.ready_at AS same
    FROM ratchet.workflow_runs r
    JOIN ratchet.step_runs sr ON sr.run_id = r.id AND sr.name = 'pause'
    WHERE r.id = ${runId}
  `.execute(db);
  assert.equal(same[0].same, true, "the run is due at the moment the sleep is over");
});

test("a sleep saves one message, held back until the moment the sleep is over", async () => {
  await db.deleteFrom("outbox").execute();
  const runId = await store.startRun({ definition: nap, input: { ms: 60_000 } });
  await advanceAll(all);
  const first = await claim();
  await db.deleteFrom("outbox").execute();
  await finish(first);

  const { rows: saved } = await sql<{ type: string; atWake: boolean }>`
    SELECT o.type, o.available_at = sr.ready_at AS "atWake"
    FROM ratchet.outbox o, ratchet.step_runs sr
    WHERE sr.run_id = ${runId} AND sr.name = 'pause'
  `.execute(db);
  assert.deepEqual(saved, [{ type: "work_ready", atWake: true }]);
});

test("a sleeping run holds no worker: there is nothing to advance and nothing to claim", async () => {
  await startSleeping();

  assert.equal(await store.advanceRun({ workflows: all, advance }), false);
  assert.equal(
    await store.claimStep({ workerId: "by-hand", workflows: all, order: "fair", defaults }),
    null,
  );
});

test("once its time has passed, a sleep is over and the run carries on", async () => {
  const runId = await startSleeping();
  await passTime(runId, "pause");

  assert.equal(await store.advanceRun({ workflows: all, advance }), true);

  assert.deepEqual(await rows(runId), [
    { name: "before", kind: "step", status: "succeeded" },
    { name: "pause", kind: "sleep", status: "succeeded" },
    { name: "after", kind: "step", status: "ready" },
  ]);
  assert.deepEqual(await eventsFor(runId, "pause"), ["sleep_started", "sleep_finished"]);
  assert.equal((await runRow(runId)).dueInS, null, "nothing more to wake for");

  await finish(await claim());
  const run = await runRow(runId);
  assert.equal(run.status, "succeeded");
  assert.equal(run.output, 1);
});

test("a step finishing beside a sleep doesn't end the sleep, or lose the run's mark", async () => {
  const runId = await store.startRun({ definition: beside, input: { ms: 60_000 } });
  await advanceAll(all);
  assert.deepEqual(await rows(runId), [
    { name: "pause", kind: "sleep", status: "sleeping" },
    { name: "work", kind: "step", status: "ready" },
  ]);

  await finish(await claim());

  const run = await runRow(runId);
  assert.equal(run.status, "running");
  assert.equal(run.dueInS, 60);
  assert.deepEqual(await eventsFor(runId, "pause"), ["sleep_started"], "asked for once");

  await passTime(runId, "pause");
  await advanceAll(all);
  assert.deepEqual((await runRow(runId)).output, "both");
});

test("a sleep that is over before a step beside it finishes waits for the step", async () => {
  const runId = await store.startRun({ definition: beside, input: { ms: 60_000 } });
  await advanceAll(all);
  const work = await claim();
  await passTime(runId, "pause");

  // The step's own result advances the run, and finds the sleep over.
  await finish(work);

  const run = await runRow(runId);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(await rows(runId), [
    { name: "pause", kind: "sleep", status: "succeeded" },
    { name: "work", kind: "step", status: "succeeded" },
  ]);
});

test("a run with two sleeps is marked for the first one to end, and then for the other", async () => {
  const runId = await store.startRun({ definition: two });
  await advanceAll(all);
  assert.equal((await runRow(runId)).dueInS, 30);

  await passTime(runId, "short");
  await advanceAll(all);

  assert.deepEqual(await rows(runId), [
    { name: "long", kind: "sleep", status: "sleeping" },
    { name: "short", kind: "sleep", status: "succeeded" },
  ]);
  const run = await runRow(runId);
  assert.equal(run.status, "running");
  assert.equal(run.dueInS, 60);
});

test("a sleep can be longer than a month", async () => {
  const fortyDays = 40 * 24 * 60 * 60 * 1000;
  const runId = await startSleeping(fortyDays);

  assert.equal((await runRow(runId)).dueInS, fortyDays / 1000);
});

test("cancelling a sleeping run skips its sleep, and the run never wakes", async () => {
  const runId = await startSleeping();

  assert.equal(await store.cancelRun({ runId }), true);

  assert.deepEqual(await rows(runId), [
    { name: "before", kind: "step", status: "succeeded" },
    { name: "pause", kind: "sleep", status: "skipped" },
  ]);
  assert.deepEqual(await eventsFor(runId, "pause"), ["sleep_started", "sleep_skipped"]);
  const run = await runRow(runId);
  assert.equal(run.status, "cancelled");
  assert.equal(run.dueInS, null);
});

test("a redriven run keeps a sleep that was over, and starts one that wasn't again", async () => {
  // Cancelled after its sleep: the sleep stays over.
  const done = await startSleeping();
  await passTime(done, "pause");
  await advanceAll(all);
  await store.cancelRun({ runId: done });
  await store.redriveRun({ runId: done });
  await advanceAll(all);
  assert.deepEqual(await rows(done), [
    { name: "before", kind: "step", status: "succeeded" },
    { name: "pause", kind: "sleep", status: "succeeded" },
    { name: "after", kind: "step", status: "ready" },
  ]);
  await db.deleteFrom("workflow_runs").execute();

  // Cancelled during its sleep, most of which had passed: it sleeps in full again.
  const during = await startSleeping(60_000);
  await db
    .updateTable("step_runs")
    .set({ ready_at: sql<Date>`now() + interval '5 seconds'` })
    .where("run_id", "=", during)
    .where("name", "=", "pause")
    .execute();
  await store.cancelRun({ runId: during });
  await store.redriveRun({ runId: during });
  await advanceAll(all);
  assert.deepEqual(await rows(during), [
    { name: "before", kind: "step", status: "succeeded" },
    { name: "pause", kind: "sleep", status: "sleeping" },
  ]);
  assert.equal((await runRow(during)).dueInS, 60);
});

test("a worker carries a run through a sleep, and not before its time", async () => {
  const engine = createWorkflowEngine({
    workflows: all,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const worker = engine.runWorker({ workerId: "sleeper" });
  try {
    const runId = await engine.startRun({ workflow: "sleeps-nap", input: { ms: 400 } });

    await wait(250);
    assert.deepEqual(
      (await rows(runId)).map((row) => row.status),
      ["succeeded", "sleeping"],
    );

    // Woken by the sleep's message: far sooner than the worker looks by itself.
    await waitForFinish([runId], 3000);
    const { rows: gap } = await sql<{ ms: number }>`
      SELECT round(extract(epoch from after.at - before.at) * 1000)::int AS ms
      FROM ratchet.events before, ratchet.events after
      WHERE before.run_id = ${runId} AND after.run_id = ${runId}
        AND before.type = 'sleep_started' AND after.type = 'step_claimed' AND after.step_name = 'after'
    `.execute(db);
    assert.ok(gap[0].ms >= 400, `the step after the sleep was claimed after ${gap[0].ms}ms`);
  } finally {
    await engine.close();
    await worker;
  }
});

test("a sleep of 0 is over on the run's next advance", async () => {
  const runId = await startSleeping(0);
  assert.deepEqual(
    (await rows(runId)).map((row) => row.status),
    ["succeeded", "sleeping"],
  );

  await advanceAll(all);
  assert.deepEqual(
    (await rows(runId)).map((row) => row.status),
    ["succeeded", "succeeded", "ready"],
  );
});
