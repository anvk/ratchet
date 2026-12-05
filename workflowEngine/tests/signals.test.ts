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

interface ApprovalInput {
  timeoutMs?: number;
}

/** A step, then a wait for `approved`, with the input's time limit if it has one. */
const approval = defineWorkflow<ApprovalInput>({
  name: "signals-approval",
  version: "1",
  async run(ctx) {
    await ctx.step("before", () => "b");
    const { timeoutMs } = ctx.input;
    const signal = await ctx.waitForSignal("approved", { timeoutMs });
    return signal === null ? "timed out" : { approved: signal.payload };
  },
});

/** A wait with no time limit and a sleep, asked for together. */
const beside = defineWorkflow({
  name: "signals-beside",
  version: "1",
  async run(ctx) {
    const [signal] = await Promise.all([ctx.waitForSignal("go"), ctx.sleep("pause", 60_000)]);
    return signal?.payload;
  },
});

const all = [approval, beside];
const advance = advanceFor(all);

// No worker processes. Most tests call the store by hand, and move a wait's
// time limit into the past instead of waiting for it.
before(async () => {
  await startWorkers(0);
  await store.syncWorkflows(all);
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

/** A run's steps, sleeps and waits, in the order the workflow asked for them. */
const rows = (runId: string) =>
  db
    .selectFrom("step_runs")
    .select(["name", "kind", "status", "output"])
    .where("run_id", "=", runId)
    .orderBy("position")
    .execute();

/** The names and payloads of the signals saved for a run and not taken, oldest first. */
const savedSignals = (runId: string) =>
  db
    .selectFrom("signals")
    .select(["name", "payload"])
    .where("run_id", "=", runId)
    .orderBy("id")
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

/** Makes a wait's time limit pass: moves it, and its run's mark, a second into the past. */
async function passTime(runId: string, name: string) {
  await db
    .updateTable("step_runs")
    .set({ ready_at: sql<Date>`now() - interval '1 second'` })
    .where("run_id", "=", runId)
    .where("name", "=", name)
    .execute();
  await db
    .updateTable("workflow_runs")
    .set({ advance_at: sql<Date>`now() - interval '1 second'` })
    .where("id", "=", runId)
    .execute();
}

/** Starts an approval run and takes it to where it is waiting for its signal. */
async function startWaiting(input: ApprovalInput = {}) {
  const runId = await store.startRun({ definition: approval, input });
  await advanceAll(all);
  await finish(await claim());
  return runId;
}

const approve = (runId: string, payload?: unknown) =>
  store.sendSignal({ runId, name: "approved", payload });

test("a run that asks for a signal is saved as waiting, and holds no worker", async () => {
  await db.deleteFrom("outbox").execute();
  const runId = await store.startRun({ definition: approval });
  await advanceAll(all);
  const first = await claim();
  await db.deleteFrom("outbox").execute();
  await finish(first);

  assert.deepEqual(await rows(runId), [
    { name: "before", kind: "step", status: "succeeded", output: 1 },
    { name: "approved", kind: "wait", status: "waiting", output: null },
  ]);
  const run = await runRow(runId);
  assert.equal(run.status, "running");
  assert.equal(run.dueInS, null, "a wait with no time limit marks the run for nothing");
  assert.deepEqual(await eventsFor(runId, "approved"), ["wait_started"]);
  assert.deepEqual(await db.selectFrom("outbox").select("type").execute(), []);

  assert.equal(await store.advanceRun({ workflows: all, advance }), false);
  assert.equal(
    await store.claimStep({ workerId: "by-hand", workflows: all, order: "fair", defaults }),
    null,
  );
});

test("a signal the run is waiting for marks it, and its next advance hands the payload over", async () => {
  const runId = await startWaiting();
  await db.deleteFrom("outbox").execute();

  assert.equal(await approve(runId, { by: "ada" }), true);

  assert.equal((await runRow(runId)).dueInS, 0);
  assert.deepEqual(await db.selectFrom("outbox").select("type").execute(), [
    { type: "work_ready" },
  ]);
  assert.deepEqual(await savedSignals(runId), [{ name: "approved", payload: { by: "ada" } }]);

  assert.equal(await store.advanceRun({ workflows: all, advance }), true);

  const run = await runRow(runId);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, { approved: { by: "ada" } });
  assert.deepEqual((await rows(runId))[1], {
    name: "approved",
    kind: "wait",
    status: "succeeded",
    output: { by: "ada" },
  });
  assert.deepEqual(await eventsFor(runId, "approved"), ["wait_started", "wait_finished"]);
  assert.deepEqual(await savedSignals(runId), [], "a signal is taken once");
});

test("a signal sent before the run asks for it is kept, and taken when it asks", async () => {
  const runId = await store.startRun({ definition: approval });
  await advanceAll(all);
  const first = await claim();

  assert.equal(await approve(runId, "early"), true);
  assert.deepEqual(await savedSignals(runId), [{ name: "approved", payload: "early" }]);
  assert.equal(
    await store.advanceRun({ workflows: all, advance }),
    false,
    "nothing is waiting for it, so there is nothing to advance",
  );

  // The step's result advances the run, which asks for the wait and finds the
  // signal saved: the run is marked to be advanced once more.
  await finish(first);
  assert.equal((await rows(runId))[1].status, "waiting");
  assert.equal((await runRow(runId)).dueInS, 0);

  await advanceAll(all);
  const run = await runRow(runId);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, { approved: "early" });
  assert.deepEqual(await savedSignals(runId), []);
});

test("a signal with no payload hands over null, which isn't a timeout", async () => {
  const runId = await startWaiting({ timeoutMs: 60_000 });
  await approve(runId);
  await advanceAll(all);

  assert.deepEqual((await runRow(runId)).output, { approved: null });
});

test("a signal of another name is kept, and leaves the wait and the run as they were", async () => {
  const runId = await startWaiting();

  assert.equal(await store.sendSignal({ runId, name: "rejected", payload: 1 }), true);

  assert.equal((await runRow(runId)).dueInS, null);
  assert.equal(await store.advanceRun({ workflows: all, advance }), false);
  assert.equal((await rows(runId))[1].status, "waiting");
  assert.deepEqual(await savedSignals(runId), [{ name: "rejected", payload: 1 }]);
});

test("a wait takes the oldest signal of its name, and the rest stay saved", async () => {
  const runId = await startWaiting();
  await approve(runId, "first");
  await approve(runId, "second");
  await advanceAll(all);

  assert.deepEqual((await runRow(runId)).output, { approved: "first" });
  assert.deepEqual(await savedSignals(runId), [{ name: "approved", payload: "second" }]);
});

test("a wait with a time limit marks the run for it, with one message held back until then", async () => {
  await db.deleteFrom("outbox").execute();
  const runId = await store.startRun({ definition: approval, input: { timeoutMs: 60_000 } });
  await advanceAll(all);
  const first = await claim();
  await db.deleteFrom("outbox").execute();
  await finish(first);

  assert.equal((await runRow(runId)).dueInS, 60);
  const { rows: saved } = await sql<{ type: string; atLimit: boolean; marked: boolean }>`
    SELECT o.type, o.available_at = sr.ready_at AS "atLimit", r.advance_at = sr.ready_at AS marked
    FROM outbox o, step_runs sr JOIN workflow_runs r ON r.id = sr.run_id
    WHERE sr.run_id = ${runId} AND sr.name = 'approved'
  `.execute(db);
  assert.deepEqual(saved, [{ type: "work_ready", atLimit: true, marked: true }]);
  assert.equal(await store.advanceRun({ workflows: all, advance }), false);
});

test("a wait whose time limit passes times out, and the workflow is handed null", async () => {
  const runId = await startWaiting({ timeoutMs: 60_000 });
  await passTime(runId, "approved");

  assert.equal(await store.advanceRun({ workflows: all, advance }), true);

  const run = await runRow(runId);
  assert.equal(run.status, "succeeded");
  assert.equal(run.output, "timed out");
  assert.deepEqual((await rows(runId))[1], {
    name: "approved",
    kind: "wait",
    status: "timed_out",
    output: null,
  });
  assert.deepEqual(await eventsFor(runId, "approved"), ["wait_started", "wait_timed_out"]);
});

test("a signal that comes before a wait is ended beats a time limit that has passed", async () => {
  const runId = await startWaiting({ timeoutMs: 60_000 });
  await passTime(runId, "approved");
  await approve(runId, "just in time");

  await advanceAll(all);

  assert.deepEqual((await runRow(runId)).output, { approved: "just in time" });
  assert.equal((await rows(runId))[1].status, "succeeded");
});

test("a wait that timed out stays timed out: a later signal is kept, not handed to it", async () => {
  const runId = await store.startRun({ definition: beside });
  await advanceAll(all);
  // Not the workflow's own wait: one more, already timed out, to send a signal after.
  await db
    .updateTable("step_runs")
    .set({ status: "timed_out", finished_at: sql<Date>`now()` })
    .where("run_id", "=", runId)
    .where("name", "=", "go")
    .execute();

  assert.equal(await store.sendSignal({ runId, name: "go", payload: "late" }), true);

  assert.equal((await runRow(runId)).dueInS, 60, "only its sleep marks the run");
  assert.equal((await rows(runId))[0].status, "timed_out");
  assert.deepEqual(await savedSignals(runId), [{ name: "go", payload: "late" }]);
});

test("a run waiting beside a sleep is marked for the sleep, and for now once its signal comes", async () => {
  const runId = await store.startRun({ definition: beside });
  await advanceAll(all);
  assert.equal((await runRow(runId)).dueInS, 60);

  await store.sendSignal({ runId, name: "go", payload: "now" });
  assert.equal((await runRow(runId)).dueInS, 0);
  await advanceAll(all);

  assert.deepEqual(
    (await rows(runId)).map((row) => [row.name, row.status]),
    [
      ["go", "succeeded"],
      ["pause", "sleeping"],
    ],
  );
  const run = await runRow(runId);
  assert.equal(run.status, "running");
  assert.equal(run.dueInS, 60, "back to waiting for its sleep");
});

test("a signal for a run that has finished, or doesn't exist, is refused and not saved", async () => {
  const done = await startWaiting();
  await approve(done);
  await advanceAll(all);
  assert.equal(await approve(done, "again"), false);

  const cancelled = await startWaiting();
  await store.cancelRun({ runId: cancelled });
  assert.equal(await approve(cancelled), false);

  assert.equal(await approve("00000000-0000-0000-0000-000000000000"), false);
  assert.deepEqual(await db.selectFrom("signals").select("name").execute(), []);
});

test("cancelling a waiting run skips its wait", async () => {
  const runId = await startWaiting({ timeoutMs: 60_000 });

  assert.equal(await store.cancelRun({ runId }), true);

  assert.equal((await rows(runId))[1].status, "skipped");
  assert.deepEqual(await eventsFor(runId, "approved"), ["wait_started", "wait_skipped"]);
  const run = await runRow(runId);
  assert.equal(run.status, "cancelled");
  assert.equal(run.dueInS, null);
});

test("a redriven run keeps the payload of a wait that got its signal", async () => {
  const runId = await store.startRun({ definition: beside });
  await advanceAll(all);
  await store.sendSignal({ runId, name: "go", payload: "kept" });
  await advanceAll(all);
  await store.cancelRun({ runId });

  await store.redriveRun({ runId });
  await advanceAll(all);

  assert.deepEqual(
    (await rows(runId)).map((row) => [row.name, row.status, row.output]),
    [
      ["go", "succeeded", "kept"],
      ["pause", "sleeping", null],
    ],
  );
});

test("a redriven run asks again for a wait that timed out, and takes a signal that came since", async () => {
  // Timed out, and then cancelled while a step ran. Here the step is the run's
  // first, so the run is put there by hand: timed out, with a late signal saved.
  const runId = await startWaiting({ timeoutMs: 60_000 });
  await db
    .updateTable("step_runs")
    .set({ status: "timed_out", finished_at: sql<Date>`now()` })
    .where("run_id", "=", runId)
    .where("name", "=", "approved")
    .execute();
  await approve(runId, "late");
  await store.cancelRun({ runId });

  await store.redriveRun({ runId });
  await advanceAll(all);

  const run = await runRow(runId);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, { approved: "late" });
});

test("the engine refuses a signal with no name", async () => {
  const engine = createWorkflowEngine({
    workflows: all,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const runId = await startWaiting();

  await assert.rejects(engine.sendSignal({ runId, name: " " }), /A signal needs a name/);
  assert.deepEqual(await savedSignals(runId), []);
  await engine.close();
});

test("a worker carries a run through a wait once its signal is sent, and through a timeout", async () => {
  const engine = createWorkflowEngine({
    workflows: all,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const worker = engine.runWorker({ workerId: "waiter" });
  try {
    const signalled = await engine.startRun({ workflow: "signals-approval" });
    const limited = await engine.startRun({
      workflow: "signals-approval",
      input: { timeoutMs: 400 },
    });

    await wait(250);
    for (const runId of [signalled, limited]) {
      assert.deepEqual(
        (await rows(runId)).map((row) => row.status),
        ["succeeded", "waiting"],
      );
    }

    assert.equal(await engine.sendSignal({ runId: signalled, name: "approved", payload: 7 }), true);
    // Woken by messages: far sooner than the worker looks by itself.
    await waitForFinish([signalled, limited], 3000);

    assert.deepEqual((await runRow(signalled)).output, { approved: 7 });
    assert.equal((await runRow(limited)).output, "timed out");
  } finally {
    await engine.close();
    await worker;
  }
});
