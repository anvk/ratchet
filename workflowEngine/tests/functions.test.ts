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
import {
  createWorkflowEngine,
  defineWorkflow,
  NonRetryableError,
  StepFailedError,
  type WorkflowDefinition,
} from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";

// What a workflow written as code can do, on the real store. No worker
// processes: each test runs its own workers in this process, so it can use
// workflows nothing else knows, or advance and claim by hand.
before(() => startWorkers(0));
after(() => stopWorkers());

/** An engine for these workflows on the shared store, which stays open when the engine closes. */
const engineFor = (definitions: WorkflowDefinition[]) =>
  createWorkflowEngine({
    workflows: definitions,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000, backoffMs: 10 },
  });

/** Starts a run of a workflow on workers in this process, waits for it to finish, and stops the workers. */
async function runToEnd<Input>(
  definition: WorkflowDefinition<Input>,
  input?: Input,
  workerCount = 1,
) {
  const engine = engineFor([definition]);
  await engine.sync();
  const workers = Array.from({ length: workerCount }, (_, i) =>
    engine.runWorker({ workerId: `runs-${definition.name}-${i + 1}` }),
  );
  try {
    const runId = await engine.startRun({ workflow: definition.name, input });
    await waitForFinish([runId], 10_000);
    return runId;
  } finally {
    await engine.close();
    await Promise.all(workers);
  }
}

/** A run's status, error, failure reason, output and mark. */
const runRow = (runId: string) =>
  db
    .selectFrom("workflow_runs")
    .select(["status", "error", "failure_reason", "output", "advance_at"])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();

/** A run's steps, in the order the workflow asked for them. */
const stepRows = (runId: string) =>
  db
    .selectFrom("step_runs")
    .select(["name", "status", "error", "failure_reason", "attempt", "output"])
    .where("run_id", "=", runId)
    .orderBy("position")
    .execute();

/** The names of a run's steps, in the order the workflow asked for them. */
const stepNames = async (runId: string) => (await stepRows(runId)).map((step) => step.name);

/** A run's events of one type, oldest first. */
const eventsOf = (runId: string, type: string) =>
  db
    .selectFrom("events")
    .select(["step_name", "detail"])
    .where("run_id", "=", runId)
    .where("type", "=", type)
    .orderBy("id")
    .execute();

test("a new run has no steps until a worker runs its code", async () => {
  const waiting = defineWorkflow({
    name: "fn-waiting",
    version: "1",
    run: (ctx) => ctx.step("only", () => "done"),
  });
  await store.syncWorkflows([waiting]);
  const runId = await store.startRun({ definition: waiting });

  const created = await runRow(runId);
  assert.equal(created.status, "queued");
  assert.notEqual(created.advance_at, null);
  assert.deepEqual(await stepRows(runId), []);

  await advanceAll([waiting]);
  const advanced = await runRow(runId);
  assert.equal(advanced.status, "running");
  assert.equal(advanced.advance_at, null);
  assert.deepEqual(
    (await stepRows(runId)).map(({ name, status }) => ({ name, status })),
    [{ name: "only", status: "ready" }],
  );
  await db.deleteFrom("workflow_runs").where("id", "=", runId).execute();
});

test("a workflow chooses its steps as it goes, from what earlier steps returned", async () => {
  // Asks each vendor in turn until one answers, then uses that one.
  const vendors = defineWorkflow<{ vendors: string[]; working: string }>({
    name: "fn-vendors",
    version: "1",
    async run(ctx) {
      for (const vendor of ctx.input.vendors) {
        const answered = await ctx.step(`ask-${vendor}`, () => vendor === ctx.input.working);
        if (answered) return ctx.step("use", () => ({ used: vendor }));
      }
      throw new NonRetryableError("No vendor answered");
    },
  });

  const found = await runToEnd(vendors, { vendors: ["a", "b", "c"], working: "b" });
  assert.deepEqual(await stepNames(found), ["ask-a", "ask-b", "use"]);
  const run = await runRow(found);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, { used: "b" });

  const none = await runToEnd(vendors, { vendors: ["a", "b"], working: "z" });
  assert.deepEqual(await stepNames(none), ["ask-a", "ask-b"]);
  const failed = await runRow(none);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "No vendor answered");
  assert.equal(failed.failure_reason, "non_retryable");
  const [event] = await eventsOf(none, "run_failed");
  assert.deepEqual(event.detail, { error: "No vendor answered", failureReason: "non_retryable" });
});

test("steps asked for together are all ready at once, and the workflow goes on when all are done", async () => {
  const fanOut = defineWorkflow<{ items: number }>({
    name: "fn-fan-out",
    version: "1",
    async run(ctx) {
      const doubled = await Promise.all(
        Array.from({ length: ctx.input.items }, (_, i) =>
          // A short wait, so several are running at once.
          ctx.step(`double-${i}`, () => sleep(20).then(() => i * 2)),
        ),
      );
      return ctx.step("sum", () => doubled.reduce((total, n) => total + n, 0));
    },
  });

  // By hand first: every one of them is ready before any has run.
  await store.syncWorkflows([fanOut]);
  const byHand = await store.startRun({ definition: fanOut, input: { items: 3 } });
  await advanceAll([fanOut]);
  assert.deepEqual(
    (await stepRows(byHand)).map(({ name, status }) => ({ name, status })),
    [
      { name: "double-0", status: "ready" },
      { name: "double-1", status: "ready" },
      { name: "double-2", status: "ready" },
    ],
  );
  await db.deleteFrom("workflow_runs").where("id", "=", byHand).execute();

  // Four workers, so several of the twelve finish at the same moment.
  const runId = await runToEnd(fanOut, { items: 12 }, 4);
  const steps = await stepRows(runId);
  assert.equal(steps.length, 13, "the step after them is asked for once");
  assert.ok(steps.every((step) => step.status === "succeeded"));
  const claims = await db
    .selectFrom("events")
    .select("worker_id")
    .where("run_id", "=", runId)
    .where("type", "=", "step_claimed")
    .execute();
  assert.equal(claims.length, 13, "each step ran once");
  assert.ok(new Set(claims.map((c) => c.worker_id)).size > 1, "expected several workers");
  assert.deepEqual((await runRow(runId)).output, 132);
});

test("a workflow can catch a step's failure and undo what it did", async () => {
  const booking = defineWorkflow({
    name: "fn-booking",
    version: "1",
    async run(ctx) {
      const flight = await ctx.step("book-flight", () => "FL-1");
      try {
        await ctx.step(
          "book-hotel",
          () => {
            throw new Error("No rooms");
          },
          { maxAttempts: 2 },
        );
      } catch (err) {
        if (!(err instanceof StepFailedError)) throw err;
        await ctx.step("cancel-flight", () => `cancelled ${flight}`);
        return { booked: false, because: err.message, failed: err.step, reason: err.reason };
      }
      return { booked: true };
    },
  });

  const runId = await runToEnd(booking);

  assert.deepEqual(
    (await stepRows(runId)).map(({ name, status, failure_reason, attempt }) => ({
      name,
      status,
      failure_reason,
      attempt,
    })),
    [
      { name: "book-flight", status: "succeeded", failure_reason: null, attempt: 1 },
      { name: "book-hotel", status: "failed", failure_reason: "attempts_exhausted", attempt: 2 },
      { name: "cancel-flight", status: "succeeded", failure_reason: null, attempt: 1 },
    ],
  );
  const run = await runRow(runId);
  assert.equal(run.status, "succeeded", "a failure the workflow handled doesn't fail the run");
  assert.deepEqual(run.output, {
    booked: false,
    because: "No rooms",
    failed: "book-hotel",
    reason: "attempts_exhausted",
  });
});

test("an error in the workflow's own code fails the run with workflow_error, without retrying", async () => {
  const buggy = defineWorkflow({
    name: "fn-buggy",
    version: "1",
    async run(ctx) {
      await ctx.step("load", () => 20);
      throw new TypeError("value.total is not a function");
    },
  });

  const runId = await runToEnd(buggy);

  const run = await runRow(runId);
  assert.equal(run.status, "failed");
  assert.equal(run.error, "value.total is not a function");
  assert.equal(run.failure_reason, "workflow_error");
  assert.deepEqual(await stepNames(runId), ["load"]);
  assert.equal((await eventsOf(runId, "step_claimed")).length, 1);
});

test("a workflow that stops asking for a step it asked for before fails the run as nondeterministic", async () => {
  let stepName = "first-name";
  const renamed = defineWorkflow({
    name: "fn-renamed",
    version: "1",
    run: (ctx) => ctx.step(stepName, () => "done"),
  });
  await store.syncWorkflows([renamed]);
  const runId = await store.startRun({ definition: renamed });
  await advanceAll([renamed]);
  assert.deepEqual(await stepNames(runId), ["first-name"]);

  // The code changes under the run, without a new version.
  stepName = "second-name";
  const claim = await store.claimStep({
    workerId: "by-hand",
    workflows: [renamed],
    order: "fair",
    defaults,
  });
  assert.ok(claim);
  await store.completeStep({
    claim,
    output: "done",
    claimNext: false,
    defaults,
    advance: advanceFor([renamed]),
  });

  const run = await runRow(runId);
  assert.equal(run.status, "failed");
  assert.equal(run.failure_reason, "nondeterministic");
  assert.match(run.error ?? "", /didn't ask again for steps it asked for before: first-name/);
  assert.deepEqual(
    await stepNames(runId),
    ["first-name"],
    "the step it now asks for is not started",
  );
});

test("a step the code no longer asks for fails with unknown_step when a worker goes to run it", async () => {
  let stepName = "old";
  const moved = defineWorkflow({
    name: "fn-moved",
    version: "1",
    run: (ctx) => ctx.step(stepName, () => "done"),
  });
  await store.syncWorkflows([moved]);
  const runId = await store.startRun({ definition: moved });
  await advanceAll([moved]);

  // The step "old" is ready, and then a worker with different code picks it up.
  stepName = "new";
  const engine = engineFor([moved]);
  const worker = engine.runWorker({ workerId: "new-code" });
  try {
    await waitForFinish([runId], 10_000);
  } finally {
    await engine.close();
    await worker;
  }

  const [old] = await stepRows(runId);
  assert.equal(old.status, "failed");
  assert.equal(old.error, "The code of fn-moved never asked for step old");
  assert.equal(old.failure_reason, "unknown_step");
  assert.equal(old.attempt, 1, "it isn't retried: the code wouldn't ask for it next time either");
  // The run fails too. Its own reason is that its code took a different path.
  const run = await runRow(runId);
  assert.equal(run.status, "failed");
  assert.equal(run.failure_reason, "nondeterministic");
});

test("if a run's code can't be run, nothing changes and the run stays marked", async () => {
  const fragile = defineWorkflow({
    name: "fn-fragile",
    version: "1",
    run: (ctx) => ctx.step("only", () => "done"),
  });
  await store.syncWorkflows([fragile]);
  const runId = await store.startRun({ definition: fragile });

  // Stands for a worker that dies, or loses its connection, part-way through.
  await assert.rejects(
    store.advanceRun({
      workflows: [fragile],
      advance: async () => {
        throw new Error("worker died");
      },
    }),
    /worker died/,
  );

  const run = await runRow(runId);
  assert.equal(run.status, "queued");
  assert.notEqual(run.advance_at, null);
  assert.deepEqual(await stepRows(runId), []);

  // The next worker to look advances it.
  await advanceAll([fragile]);
  assert.equal((await runRow(runId)).advance_at, null);
  assert.deepEqual(await stepNames(runId), ["only"]);
  await db.deleteFrom("workflow_runs").where("id", "=", runId).execute();
});

test("two workers never run the same run's code at once", async () => {
  const once = defineWorkflow({
    name: "fn-once",
    version: "1",
    run: (ctx) => ctx.step("only", () => "done"),
  });
  await store.syncWorkflows([once]);
  const runId = await store.startRun({ definition: once });

  // The second worker looks while the first is part-way through advancing the
  // run. It waits for the first, then finds nothing left to do.
  let second: Promise<boolean> | undefined;
  let codeRuns = 0;
  const first = await store.advanceRun({
    workflows: [once],
    advance: async (run) => {
      codeRuns++;
      second = store.advanceRun({
        workflows: [once],
        advance: (again) => {
          codeRuns++;
          return advanceFor([once])(again);
        },
      });
      await sleep(100);
      return advanceFor([once])(run);
    },
  });

  assert.equal(first, true);
  await second;
  assert.equal(codeRuns, 1, "only one of the two should have run the code");
  assert.deepEqual(await stepNames(runId), ["only"]);
  assert.equal((await eventsOf(runId, "run_started")).length, 1);
  await db.deleteFrom("workflow_runs").where("id", "=", runId).execute();
});

test("a marked run that another transaction holds is waited for, not missed", async () => {
  const held = defineWorkflow({
    name: "fn-held",
    version: "1",
    run: (ctx) => ctx.step("only", () => "done"),
  });
  await store.syncWorkflows([held]);
  const runId = await store.startRun({ definition: held });

  // Something that isn't an advance holds the run for a moment, as a lease
  // sweep or a retry being scheduled would.
  let release = () => {};
  let locked = () => {};
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const holding = db.transaction().execute(async (trx) => {
    await trx
      .selectFrom("workflow_runs")
      .select("id")
      .where("id", "=", runId)
      .forNoKeyUpdate()
      .execute();
    locked();
    await new Promise<void>((resolve) => (release = resolve));
  });
  await isLocked;

  const advancing = store.advanceRun({ workflows: [held], advance: advanceFor([held]) });
  let settled = false;
  void advancing.then(() => (settled = true));
  await sleep(200);
  assert.equal(settled, false, "it should be waiting for the run, not giving up on it");

  release();
  await holding;
  assert.equal(await advancing, true);
  assert.deepEqual(await stepNames(runId), ["only"]);
  await db.deleteFrom("workflow_runs").where("id", "=", runId).execute();
});

test("when a workflow returns, a step still running is cancelled, told, and its result refused", async () => {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let slowStarted = () => {};
  const slowRunning = new Promise<void>((resolve) => (slowStarted = resolve));
  let slowSignal: AbortSignal | undefined;
  const impatient = defineWorkflow({
    name: "fn-impatient",
    version: "1",
    async run(ctx) {
      // Asked for together, but only the quick one is waited for.
      // A short lease, so the worker running it asks often whether it still owns it.
      const slow = ctx.step(
        "slow",
        (step) => {
          slowSignal = step.abortSignal;
          slowStarted();
          return released.then(() => "slow");
        },
        { leaseMs: 150 },
      );
      // Finishes once the slow one is under way, so the run ends while it runs.
      const quick = await ctx.step("quick", () => slowRunning.then(() => "quick"));
      void slow;
      return quick;
    },
  });
  const engine = engineFor([impatient]);
  await engine.sync();
  const workers = [
    engine.runWorker({ workerId: "impatient-1" }),
    engine.runWorker({ workerId: "impatient-2" }),
  ];
  try {
    const runId = await engine.startRun({ workflow: "fn-impatient" });
    await waitForFinish([runId], 10_000);

    const run = await runRow(runId);
    assert.equal(run.status, "succeeded");
    assert.deepEqual(run.output, "quick");
    const steps = Object.fromEntries((await stepRows(runId)).map((step) => [step.name, step]));
    assert.equal(steps.quick.status, "succeeded");
    assert.equal(steps.slow.status, "failed");
    assert.equal(steps.slow.failure_reason, "cancelled");
    assert.equal(steps.slow.error, "Its run finished without it");

    // Its worker's next heartbeat finds the step is no longer its own.
    await sleep(300);
    assert.equal(slowSignal?.aborted, true, "the step should be told its result won't be used");

    // Its late result is refused.
    release();
    await sleep(200);
    const after = Object.fromEntries((await stepRows(runId)).map((step) => [step.name, step]));
    assert.equal(after.slow.status, "failed");
    assert.equal(after.slow.output, null);
    assert.equal((await eventsOf(runId, "step_succeeded")).length, 1);
  } finally {
    release();
    await engine.close();
    await Promise.all(workers);
  }
});
