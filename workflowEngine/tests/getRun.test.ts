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
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { createWorkflowEngine, defineWorkflow, type Claim } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";

/** A step, a wait for the signal "approved", a sleep, and a step. */
const expense = defineWorkflow<{ amount: number }>({
  name: "getrun-expense",
  version: "3",
  async run(ctx) {
    const submitted = await ctx.step("submit", () => ({ id: "e-1" }));
    const approval = await ctx.waitForSignal<{ by: string }>("approved", { timeoutMs: 60_000 });
    await ctx.sleep("cool-off", 30_000);
    await ctx.step("pay", () => null);
    return { ...submitted, by: approval?.payload.by };
  },
});

const all = [expense];
const advance = advanceFor(all);

// No worker processes: the tests call the store by hand.
before(() => startWorkers(0));
after(() => stopWorkers());

beforeEach(async () => {
  await db.deleteFrom("workflow_runs").execute();
});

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

/** Starts an expense run and takes it to where it waits for its approval. */
async function startWaiting() {
  const runId = await store.startRun({ definition: expense, input: { amount: 40 } });
  await advanceAll(all);
  await store.completeStep({
    claim: await claim(),
    output: { id: "e-1" },
    claimNext: false,
    defaults,
    advance,
  });
  return runId;
}

/** The name, kind and status of each of a run's steps. */
const outline = (steps: { name: string; kind: string; status: string }[]) =>
  steps.map(({ name, kind, status }) => `${name}:${kind}:${status}`);

test("getRun returns null for a run that doesn't exist", async () => {
  assert.equal(await store.getRun({ runId: randomUUID() }), null);
});

test("a run that was just started is queued, with its input and no steps", async () => {
  const runId = await store.startRun({ definition: expense, input: { amount: 40 } });

  const run = await store.getRun({ runId });

  assert.ok(run);
  assert.deepEqual(
    { ...run, createdAt: null },
    {
      id: runId,
      workflow: "getrun-expense",
      version: "3",
      status: "queued",
      input: { amount: 40 },
      output: null,
      error: null,
      failureReason: null,
      createdAt: null,
      startedAt: null,
      finishedAt: null,
      steps: [],
    },
  );
  assert.ok(run.createdAt instanceof Date);
});

test("a run in progress shows what it has asked for so far, in order, and what it waits on", async () => {
  const runId = await startWaiting();

  const run = await store.getRun({ runId });

  assert.ok(run);
  assert.equal(run.status, "running");
  assert.ok(run.startedAt instanceof Date);
  assert.equal(run.finishedAt, null);
  assert.deepEqual(outline(run.steps), ["submit:step:succeeded", "approved:wait:waiting"]);

  const [submit, approved] = run.steps;
  assert.deepEqual(submit.output, { id: "e-1" });
  assert.equal(submit.attempt, 1);
  assert.ok(submit.startedAt instanceof Date);
  assert.ok(submit.finishedAt instanceof Date);

  assert.equal(approved.output, null);
  assert.equal(approved.finishedAt, null);
  const givesUpInMs = approved.readyAt.getTime() - Date.now();
  assert.ok(givesUpInMs > 50_000 && givesUpInMs <= 61_000, `gives up in ${givesUpInMs}ms`);
});

test("a wait that took its signal has the signal's payload as its output", async () => {
  const runId = await startWaiting();
  await store.sendSignal({ runId, name: "approved", payload: { by: "sam" } });
  await advanceAll(all);

  const run = await store.getRun({ runId });

  assert.ok(run);
  assert.deepEqual(outline(run.steps), [
    "submit:step:succeeded",
    "approved:wait:succeeded",
    "cool-off:sleep:sleeping",
  ]);
  assert.deepEqual(run.steps[1].output, { by: "sam" });
});

test("a step waiting to be retried shows its attempt, its error and when it may run again", async () => {
  const runId = await store.startRun({ definition: expense, input: { amount: 40 } });
  await advanceAll(all);
  await store.failStep({
    claim: await claim(),
    error: "vendor down",
    final: null,
    defaults,
    advance,
  });

  const run = await store.getRun({ runId });

  assert.ok(run);
  assert.equal(run.status, "running");
  const [submit] = run.steps;
  assert.equal(submit.status, "ready");
  assert.equal(submit.attempt, 1);
  assert.equal(submit.error, "vendor down");
  assert.equal(submit.failureReason, null);
  assert.ok(submit.readyAt.getTime() > Date.now(), "the retry is held back");
});

test("a failed run shows why, and which step failed", async () => {
  const runId = await store.startRun({ definition: expense, input: { amount: 40 } });
  await advanceAll(all);
  await store.failStep({
    claim: await claim(),
    error: "no such account",
    final: "non_retryable",
    defaults,
    advance,
  });

  const run = await store.getRun({ runId });

  assert.ok(run);
  assert.equal(run.status, "failed");
  assert.equal(run.failureReason, "non_retryable");
  assert.equal(run.error, "no such account");
  assert.equal(run.output, null);
  assert.ok(run.finishedAt instanceof Date);
  assert.deepEqual(outline(run.steps), ["submit:step:failed"]);
  assert.equal(run.steps[0].error, "no such account");
  assert.equal(run.steps[0].failureReason, "non_retryable");
});

test("engine.getRun reads a run by its id, and a finished one has its output", async () => {
  const engine = createWorkflowEngine({
    workflows: all,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const runId = await startWaiting();
  await engine.sendSignal({ runId, name: "approved", payload: { by: "sam" } });
  await advanceAll(all);
  // Makes the sleep's time pass.
  await db
    .updateTable("step_runs")
    .set({ ready_at: new Date(Date.now() - 1000) })
    .where("run_id", "=", runId)
    .where("name", "=", "cool-off")
    .execute();
  await db
    .updateTable("workflow_runs")
    .set({ advance_at: new Date(Date.now() - 1000) })
    .where("id", "=", runId)
    .execute();
  await advanceAll(all);
  await store.completeStep({
    claim: await claim(),
    output: null,
    claimNext: false,
    defaults,
    advance,
  });

  const run = await engine.getRun(runId);

  assert.ok(run);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, { id: "e-1", by: "sam" });
  assert.deepEqual(outline(run.steps), [
    "submit:step:succeeded",
    "approved:wait:succeeded",
    "cool-off:sleep:succeeded",
    "pay:step:succeeded",
  ]);
  assert.equal(await engine.getRun(randomUUID()), null);
});
