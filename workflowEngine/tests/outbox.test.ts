import { advanceAll, advanceFor, defaults, startWorkers, stopWorkers, store } from "./harness.ts";

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { sql } from "kysely";
import { defineWorkflow, StepFailedError, type Claim } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";

/** One step after another. */
const chain = defineWorkflow({
  name: "outbox-chain",
  version: "1",
  async run(ctx) {
    await ctx.step("first", () => 1);
    await ctx.step("second", () => 2);
  },
});

/** One step, then two asked for together. */
const fan = defineWorkflow({
  name: "outbox-fan",
  version: "1",
  async run(ctx) {
    await ctx.step("first", () => 1);
    await Promise.all([ctx.step("left", () => 2), ctx.step("right", () => 3)]);
  },
});

/** Asks for nothing. */
const empty = defineWorkflow({ name: "outbox-empty", version: "1", run: async () => "done" });

/** Carries on with another step when its first one fails for good. */
const catching = defineWorkflow({
  name: "outbox-catching",
  version: "1",
  async run(ctx) {
    try {
      await ctx.step("risky", () => 1, { maxAttempts: 1 });
    } catch (err) {
      if (!(err instanceof StepFailedError)) throw err;
      await ctx.step("undo", () => 2);
    }
  },
});

const all = [chain, fan, empty, catching];
const advance = advanceFor(all);

// No workers and no orchestrator: these tests call the store by hand and look
// at what each call leaves in the outbox.
before(async () => {
  await startWorkers(0);
  await store.syncWorkflows(all);
});
after(() => stopWorkers());

beforeEach(async () => {
  await db.deleteFrom("workflow_runs").execute();
  await db.deleteFrom("outbox").execute();
});

/** The messages in the outbox, oldest first, with how long each is held back. */
const messages = () =>
  db
    .selectFrom("outbox")
    .select([
      "type",
      sql<number>`round(extract(epoch from available_at - created_at) * 1000)::int`.as("heldMs"),
    ])
    .orderBy("id")
    .execute();

const workReady = { type: "work_ready", heldMs: 0 };

/** Empties the outbox, so a test sees only what its next call leaves. */
const clearOutbox = () => db.deleteFrom("outbox").execute();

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

/** Starts a run, advances it and claims its first step, then empties the outbox. */
async function startAndClaim(definition: typeof chain) {
  const runId = await store.startRun({ definition });
  await advanceAll(all);
  const first = await claim();
  await clearOutbox();
  return { runId, first };
}

test("starting a run saves one message, and a repeated idempotency key saves none", async () => {
  await store.startRun({ definition: chain, idempotencyKey: "outbox-once" });
  assert.deepEqual(await messages(), [workReady]);
  await clearOutbox();

  await store.startRun({ definition: chain, idempotencyKey: "outbox-once" });
  assert.deepEqual(await messages(), []);
});

test("a run that waits for its group saves no message until it is given the slot", async () => {
  const concurrency = { key: "outbox-group", limit: 1 };
  const holder = await store.startRun({ definition: chain, concurrency });
  await clearOutbox();

  await store.startRun({ definition: chain, concurrency });
  assert.deepEqual(await messages(), [], "nothing for a worker to do yet");

  // Cancelling the holder makes no work of its own; the slot it frees does.
  await store.cancelRun({ runId: holder });
  assert.deepEqual(await messages(), [workReady]);
});

test("advancing a run saves a message if it asks for a step", async () => {
  await store.startRun({ definition: chain });
  await clearOutbox();
  await advanceAll(all);
  assert.deepEqual(await messages(), [workReady]);
  await clearOutbox();

  await store.startRun({ definition: empty });
  await clearOutbox();
  await advanceAll(all);
  assert.deepEqual(await messages(), [], "a run that finished left nothing to do");
});

test("finishing a step saves a message for the next one, unless the worker takes it itself", async () => {
  const { first } = await startAndClaim(chain);
  await store.completeStep({ claim: first, output: 1, claimNext: false, defaults, advance });
  assert.deepEqual(await messages(), [workReady]);
  await clearOutbox();

  // The run's last step: nothing follows it.
  await store.completeStep({ claim: await claim(), output: 2, claimNext: true, defaults, advance });
  assert.deepEqual(await messages(), []);

  const again = await startAndClaim(chain);
  const { next } = await store.completeStep({
    claim: again.first,
    output: 1,
    claimNext: true,
    defaults,
    advance,
  });
  assert.equal(next?.stepName, "second");
  assert.deepEqual(await messages(), [], "no other worker can take the step");
});

test("a worker that takes one of two next steps saves a message for the other", async () => {
  const { first } = await startAndClaim(fan);
  const { next } = await store.completeStep({
    claim: first,
    output: 1,
    claimNext: true,
    defaults,
    advance,
  });
  assert.equal(next?.stepName, "left");
  assert.deepEqual(await messages(), [workReady]);
});

test("a step that will retry saves a message held back until its backoff is over", async () => {
  const { first } = await startAndClaim(chain);
  const { retryInMs } = await store.failStep({
    claim: first,
    error: "Down",
    final: null,
    defaults,
    advance,
  });
  assert.ok(retryInMs && retryInMs > 0);
  assert.deepEqual(await messages(), [{ type: "work_ready", heldMs: retryInMs }]);

  const step = await db
    .selectFrom("step_runs as sr")
    .select(sql<boolean>`sr.ready_at = (SELECT available_at FROM outbox)`.as("sameMoment"))
    .where("sr.id", "=", first.stepRunId)
    .executeTakeFirstOrThrow();
  assert.equal(step.sameMoment, true, "the message is due when the step can be claimed");
});

test("a step that fails for good saves a message only if the run asks for more", async () => {
  const failing = await startAndClaim(chain);
  await store.failStep({
    claim: failing.first,
    error: "Declined",
    final: "non_retryable",
    defaults,
    advance,
  });
  assert.deepEqual(await messages(), [], "the run failed with it");

  const caught = await startAndClaim(catching);
  await store.failStep({ claim: caught.first, error: "Down", final: null, defaults, advance });
  assert.deepEqual(await messages(), [workReady], "the run asked for its undo step");
});

test("a late result, which changes nothing, saves no message", async () => {
  const { runId, first } = await startAndClaim(chain);
  await store.cancelRun({ runId });
  await clearOutbox();

  await store.completeStep({ claim: first, output: 1, claimNext: true, defaults, advance });
  await store.failStep({ claim: first, error: "x", final: null, defaults, advance });
  assert.deepEqual(await messages(), []);
});

test("a swept step saves a message, whether it is made ready or fails its run", async () => {
  const expire = (stepRunId: string) =>
    db
      .updateTable("step_runs")
      .set({ lease_expires_at: sql<Date>`now() - interval '1 second'` })
      .where("id", "=", stepRunId)
      .execute();

  const { first } = await startAndClaim(chain);
  await expire(first.stepRunId);
  assert.equal(await store.sweepExpiredLeases({ defaults }), 1);
  assert.deepEqual(await messages(), [workReady], "the step can be claimed again");
  await clearOutbox();
  assert.equal(await store.sweepExpiredLeases({ defaults }), 0);
  assert.deepEqual(await messages(), [], "nothing was swept");

  // Its second and, with these defaults, last attempt.
  const second = await claim();
  await expire(second.stepRunId);
  await store.sweepExpiredLeases({ defaults: { ...defaults, maxAttempts: 2 } });
  assert.deepEqual(await messages(), [workReady], "the run is marked for a worker");
});

test("redriving a run saves a message, and cancelling one doesn't", async () => {
  const { runId } = await startAndClaim(chain);
  assert.equal(await store.cancelRun({ runId }), true);
  assert.deepEqual(await messages(), []);

  assert.equal(await store.redriveRun({ runId }), true);
  assert.deepEqual(await messages(), [workReady]);
});
