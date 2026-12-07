import {
  advanceAll,
  advanceFor,
  defaults,
  messageBroker,
  startWorkers,
  stopWorkers,
  store,
  waitForFinish,
  withoutDeadlocks,
} from "./harness.ts";

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { sql } from "kysely";
import { createWorkflowEngine, defineWorkflow, type Claim } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";

/** Two steps, one after the other. */
const chain = defineWorkflow({
  name: "inv-chain",
  version: "1",
  async run(ctx) {
    await ctx.step("first", () => 1);
    return ctx.step("second", () => 2);
  },
});

/** Two steps asked for together. */
const pair = defineWorkflow({
  name: "inv-pair",
  version: "1",
  async run(ctx) {
    return Promise.all([ctx.step("left", () => "l"), ctx.step("right", () => "r")]);
  },
});

const SIGNALS = ["a", "b", "c", "d"];

/** Waits for four signals at once, then runs a step. */
const gathering = defineWorkflow({
  name: "inv-gathering",
  version: "1",
  async run(ctx) {
    const got = await Promise.all(
      SIGNALS.map((name) => ctx.waitForSignal<number>(name, { timeoutMs: 60_000 })),
    );
    await ctx.step("after", () => null);
    return got.map((signal) => signal?.payload ?? "timed out");
  },
});

/** The idempotency key each attempt of the retried step was given. */
const keysSeen: string[] = [];

/** A step that fails on its first two attempts. */
const retried = defineWorkflow({
  name: "inv-retried",
  version: "1",
  run: (ctx) =>
    ctx.step(
      "charge",
      (step) => {
        keysSeen.push(step.idempotencyKey);
        if (step.attempt < 3) throw new Error("not yet");
        return step.attempt;
      },
      { backoffMs: 0 },
    ),
});

const byHand = [chain, pair];
const advance = advanceFor(byHand);

// No worker processes. Most tests call the store by hand; two run workers of
// their own, in this process, for workflows the others don't touch.
before(() => startWorkers(0));
after(() => stopWorkers());

beforeEach(async () => {
  await db.deleteFrom("workflow_runs").execute();
});

/** Claims a ready step of the by-hand workflows. */
async function claim(workerId = "by-hand"): Promise<Claim> {
  const claimed = await store.claimStep({ workerId, workflows: byHand, order: "fair", defaults });
  assert.ok(claimed, "there should be a step to claim");
  return claimed;
}

/** A run's steps, in the order the workflow asked for them. */
const stepsOf = (runId: string) =>
  db
    .selectFrom("step_runs")
    .select(["name", "status", "attempt", "output", "failure_reason"])
    .where("run_id", "=", runId)
    .orderBy("position")
    .execute();

/** How many events of one type a run has. */
async function eventCount(runId: string, type: string) {
  const events = await db
    .selectFrom("events")
    .select("id")
    .where("run_id", "=", runId)
    .where("type", "=", type)
    .execute();
  return events.length;
}

const runStatus = async (runId: string) =>
  (
    await db
      .selectFrom("workflow_runs")
      .select("status")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow()
  ).status;

test("an expired lease is swept once, however many orchestrators sweep at the same moment", async () => {
  const runId = await store.startRun({ definition: chain });
  await advanceAll(byHand);
  await claim();
  await db
    .updateTable("step_runs")
    .set({ lease_expires_at: sql<Date>`now() - interval '1 second'` })
    .where("run_id", "=", runId)
    .execute();

  const swept = await Promise.all(
    Array.from({ length: 8 }, () => store.sweepExpiredLeases({ defaults })),
  );

  assert.equal(
    swept.reduce((sum, count) => sum + count, 0),
    1,
  );
  assert.equal(await eventCount(runId, "step_lease_expired"), 1);
  const [first] = await stepsOf(runId);
  assert.equal(first.status, "ready");
  assert.equal(first.attempt, 1, "the attempt it lost still counts");
});

test("a step's result isn't saved if the run can't be advanced with it", async () => {
  const runId = await store.startRun({ definition: chain });
  await advanceAll(byHand);
  const claimed = await claim();

  await assert.rejects(
    store.completeStep({
      claim: claimed,
      output: 1,
      claimNext: false,
      defaults,
      advance: () => Promise.reject(new Error("no code for this run")),
    }),
    /no code for this run/,
  );

  assert.deepEqual(await stepsOf(runId), [
    { name: "first", status: "running", attempt: 1, output: null, failure_reason: null },
  ]);
  assert.equal(await eventCount(runId, "step_succeeded"), 0);

  // The same worker can still save it once the code can be run.
  const saved = await store.completeStep({
    claim: claimed,
    output: 1,
    claimNext: false,
    defaults,
    advance,
  });
  assert.equal(saved.completed, true);
  assert.deepEqual(
    (await stepsOf(runId)).map((step) => `${step.name}:${step.status}`),
    ["first:succeeded", "second:ready"],
  );
});

test("a step's final failure isn't saved if the run can't be advanced with it", async () => {
  const runId = await store.startRun({ definition: chain });
  await advanceAll(byHand);
  const claimed = await claim();

  await assert.rejects(
    store.failStep({
      claim: claimed,
      error: "declined",
      final: "non_retryable",
      defaults,
      advance: () => Promise.reject(new Error("no code for this run")),
    }),
    /no code for this run/,
  );

  assert.equal((await stepsOf(runId))[0].status, "running");
  assert.equal(await runStatus(runId), "running");
  assert.equal(await eventCount(runId, "step_failed"), 0);
});

test("when one of two steps fails its run, the other is stopped and its result refused", async () => {
  const runId = await store.startRun({ definition: pair });
  await advanceAll(byHand);
  // Both are ready at once, so either may be claimed first.
  const claims = [await claim("worker-one"), await claim("worker-two")];
  const left = claims.find((claimed) => claimed.stepName === "left")!;
  const right = claims.find((claimed) => claimed.stepName === "right")!;
  assert.ok(left && right, "both steps were claimed");

  await store.failStep({
    claim: left,
    error: "declined",
    final: "non_retryable",
    defaults,
    advance,
  });

  assert.equal(await runStatus(runId), "failed");
  assert.deepEqual(
    (await stepsOf(runId)).map((step) => `${step.name}:${step.status}:${step.failure_reason}`),
    ["left:failed:non_retryable", "right:failed:cancelled"],
  );
  assert.equal(await store.extendLease(right), false, "its worker is told at its next heartbeat");
  const late = await store.completeStep({
    claim: right,
    output: "r",
    claimNext: false,
    defaults,
    advance,
  });
  assert.equal(late.completed, false);
  assert.equal((await stepsOf(runId))[1].output, null);
});

test("the database refuses a failed step or run with no reason, and a reason on one that didn't fail", async () => {
  const runId = await store.startRun({ definition: chain });
  await advanceAll(byHand);
  const refused = /violates check constraint/;

  await assert.rejects(
    db.updateTable("step_runs").set({ status: "failed" }).where("run_id", "=", runId).execute(),
    refused,
  );
  await assert.rejects(
    db
      .updateTable("step_runs")
      .set({ failure_reason: "lost_worker" })
      .where("run_id", "=", runId)
      .execute(),
    refused,
  );
  await assert.rejects(
    db.updateTable("workflow_runs").set({ status: "failed" }).where("id", "=", runId).execute(),
    refused,
  );
  await assert.rejects(
    db
      .updateTable("workflow_runs")
      .set({ failure_reason: "workflow_error" })
      .where("id", "=", runId)
      .execute(),
    refused,
  );
});

test("the database refuses a step saved as sleeping or waiting, and a sleep or wait saved as running", async () => {
  const runId = await store.startRun({ definition: chain });
  await advanceAll(byHand);
  const refused = /violates check constraint/;
  const set = (values: {
    status?: "sleeping" | "waiting" | "timed_out";
    kind?: "sleep" | "wait";
  }) => db.updateTable("step_runs").set(values).where("run_id", "=", runId).execute();

  await assert.rejects(set({ status: "sleeping" }), refused);
  await assert.rejects(set({ status: "waiting" }), refused);
  await assert.rejects(set({ status: "timed_out" }), refused);
  await claim();
  await assert.rejects(set({ kind: "sleep" }), refused);
  await assert.rejects(set({ kind: "wait" }), refused);
});

test("signals sent while workers are advancing their runs are each handed over once, with no deadlock", async () => {
  const engine = createWorkflowEngine({
    workflows: [gathering],
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const workers = [1, 2, 3].map((n) => engine.runWorker({ workerId: `gatherer-${n}` }));
  try {
    const runIds = await Promise.all(
      Array.from({ length: 12 }, () => engine.startRun({ workflow: gathering.name })),
    );

    // Some arrive before their run has asked for them, some after.
    await withoutDeadlocks(async () => {
      await Promise.all(
        runIds.flatMap((runId, run) =>
          SIGNALS.map((name, index) =>
            engine.sendSignal({ runId, name, payload: run * 10 + index }),
          ),
        ),
      );
      await waitForFinish(runIds, 20_000);
    });

    for (const [run, runId] of runIds.entries()) {
      const read = await engine.getRun(runId);
      assert.equal(read?.status, "succeeded");
      assert.deepEqual(
        read?.output,
        SIGNALS.map((_, index) => run * 10 + index),
      );
      assert.equal(await eventCount(runId, "wait_started"), SIGNALS.length);
      assert.equal(await eventCount(runId, "wait_finished"), SIGNALS.length);
    }
    const unread = await db.selectFrom("signals").select("id").execute();
    assert.deepEqual(unread, [], "every signal was taken");
  } finally {
    await engine.close();
    await Promise.all(workers);
  }
});

test("every attempt of a step is given the same idempotency key", async () => {
  const engine = createWorkflowEngine({
    workflows: [retried],
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const worker = engine.runWorker({ workerId: "retrier" });
  try {
    const runId = await engine.startRun({ workflow: retried.name });
    await waitForFinish([runId], 10_000);

    assert.equal((await engine.getRun(runId))?.output, 3);
    assert.deepEqual(keysSeen, Array(3).fill(`${runId}:charge`));
  } finally {
    await engine.close();
    await worker;
  }
});
