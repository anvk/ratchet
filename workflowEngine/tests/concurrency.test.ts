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
import { sql } from "kysely";
import { createWorkflowEngine, defineWorkflow, type Claim } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";
import { exclusive, paired, pipeline } from "./fixtures/workflows.ts";

// Real worker processes run the fixtures. The `line` workflow below is unknown
// to them, so its runs only move when a test moves them by hand.

interface LineInput {
  group?: string;
}

/** A one-step workflow whose runs are grouped by input.group, one at a time. */
const line = defineWorkflow<LineInput>({
  name: "concurrency-line",
  version: "1",
  concurrency: { key: (input) => input.group ?? null, limit: 1 },
  async run(ctx) {
    await ctx.step("only", () => null, { maxAttempts: 1 });
  },
});
const advance = advanceFor([line]);

/** An engine with the fixtures and `line`, to start runs the way an application would. */
const engine = createWorkflowEngine({
  workflows: [exclusive, paired, pipeline, line],
  store,
  messageBroker,
  settings: { timeoutMs: 60_000 },
});

before(async () => {
  await startWorkers(4);
  await engine.sync();
});
after(() => stopWorkers());

const startLine = (input: LineInput) => engine.startRun({ workflow: "concurrency-line", input });

/**
 * Does a worker's part for `line` by hand: runs the code of every marked run,
 * then claims the one step that is ready.
 */
async function claimLine(): Promise<Claim> {
  await advanceAll([line]);
  const claim = await store.claimStep({
    workerId: "by-hand",
    workflows: [line],
    order: "fair",
    defaults,
  });
  assert.ok(claim, "a step of the line workflow should be ready");
  return claim;
}

const succeed = (claim: Claim) =>
  store.completeStep({ claim, output: null, claimNext: false, defaults, advance });

/** Fails the step, which has one attempt, and so its run, with attempts_exhausted. */
const fail = (claim: Claim) =>
  store.failStep({ claim, error: "Down", final: null, defaults, advance });

/** A run's row, as the tests check it. */
const runRow = (runId: string) =>
  db
    .selectFrom("workflow_runs")
    .select([
      "status",
      "failure_reason",
      "concurrency_key",
      "concurrency_limit",
      "admitted_at",
      "advance_at",
      "finished_at",
    ])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();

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

const stepCount = async (runId: string) =>
  (await db.selectFrom("step_runs").select("id").where("run_id", "=", runId).execute()).length;

test("defineWorkflow rejects a concurrency limit that isn't a whole, positive number", () => {
  const define = (limit: number) =>
    defineWorkflow({
      name: "concurrency-bad",
      version: "1",
      concurrency: { key: () => "a", limit },
      run: () => null,
    });
  for (const limit of [0, -1, 1.5]) {
    assert.throws(() => define(limit), /needs a whole, positive concurrency limit/);
  }
  for (const limit of [1, 5]) {
    assert.doesNotThrow(() => define(limit));
  }
});

test("a run records its group's key and limit, and is admitted when a slot is free", async () => {
  const runId = await startLine({ group: "records" });
  const run = await runRow(runId);
  assert.equal(run.concurrency_key, "records");
  assert.equal(run.concurrency_limit, 1);
  assert.notEqual(run.admitted_at, null);
  assert.notEqual(run.advance_at, null, "and is marked for a worker");
  assert.deepEqual(await eventTypes(runId), ["run_queued", "run_admitted"]);
  await succeed(await claimLine());
});

test("a run whose key is null, or whose workflow has no concurrency, is in no group", async () => {
  const noKey = await startLine({});
  const noConcurrency = await engine.startRun({ workflow: "pipeline" });
  for (const runId of [noKey, noConcurrency]) {
    const run = await runRow(runId);
    assert.equal(run.concurrency_key, null);
    assert.equal(run.concurrency_limit, null);
    assert.equal(run.admitted_at, null);
  }
  assert.notEqual((await runRow(noKey)).advance_at, null, "it is marked at once");
  assert.deepEqual(await eventTypes(noKey), ["run_queued"]);
  await succeed(await claimLine());
  await waitForFinish([noConcurrency]);
});

test("a key function that throws starts no run", async () => {
  const picky = defineWorkflow<LineInput>({
    name: "concurrency-picky",
    version: "1",
    concurrency: {
      key: (input) => {
        if (!input.group) throw new Error("A run needs a group");
        return input.group;
      },
      limit: 1,
    },
    run: () => null,
  });
  const pickyEngine = createWorkflowEngine({
    workflows: [picky],
    store,
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  await pickyEngine.sync();
  await assert.rejects(
    pickyEngine.startRun({ workflow: "concurrency-picky", input: {} }),
    /A run needs a group/,
  );
  const runs = await db
    .selectFrom("workflow_runs as r")
    .innerJoin("workflows as w", "w.id", "r.workflow_id")
    .select("r.id")
    .where("w.name", "=", "concurrency-picky")
    .execute();
  assert.equal(runs.length, 0);
});

test("a run that has to wait isn't marked, and has no steps, until it is admitted", async () => {
  const first = await startLine({ group: "waiting" });
  const second = await startLine({ group: "waiting" });
  const firstClaim = await claimLine();
  assert.equal(firstClaim.runId, first);

  const waiting = await runRow(second);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.admitted_at, null);
  assert.equal(waiting.advance_at, null);
  assert.equal(await stepCount(second), 0);
  assert.deepEqual(await eventTypes(second), ["run_queued", "run_waiting"]);

  // The first run finishes, and its slot goes to the second in the same transaction.
  await succeed(firstClaim);
  const admitted = await runRow(second);
  assert.notEqual(admitted.admitted_at, null);
  assert.notEqual(admitted.advance_at, null);
  assert.deepEqual(await eventTypes(second), ["run_queued", "run_waiting", "run_admitted"]);

  const secondClaim = await claimLine();
  assert.equal(secondClaim.runId, second);
  await succeed(secondClaim);
  assert.equal((await runRow(second)).status, "succeeded");
});

test("waiting runs are admitted oldest first", async () => {
  const runIds: string[] = [];
  for (let i = 0; i < 4; i++) runIds.push(await startLine({ group: "order" }));

  const admittedInOrder: string[] = [];
  for (let i = 0; i < runIds.length; i++) {
    const claim = await claimLine();
    admittedInOrder.push(claim.runId);
    await succeed(claim);
  }
  assert.deepEqual(admittedInOrder, runIds);
});

test("a run that fails frees its slot", async () => {
  const first = await startLine({ group: "failing" });
  const second = await startLine({ group: "failing" });
  await fail(await claimLine());
  assert.equal((await runRow(first)).status, "failed");

  const claim = await claimLine();
  assert.equal(claim.runId, second);
  await succeed(claim);
});

test("runs of different groups don't wait for each other", async () => {
  const a = await startLine({ group: "apart-a" });
  const b = await startLine({ group: "apart-b" });
  for (const runId of [a, b]) {
    assert.notEqual((await runRow(runId)).admitted_at, null);
    assert.ok(!(await eventTypes(runId)).includes("run_waiting"));
  }
  await succeed(await claimLine());
  await succeed(await claimLine());
});

test("a redriven run waits for a slot if its group is full", async () => {
  const a = await startLine({ group: "redrive-full" });
  await fail(await claimLine());
  assert.equal((await runRow(a)).failure_reason, "attempts_exhausted");

  // Its slot is free, so the next run takes it.
  const b = await startLine({ group: "redrive-full" });
  const bClaim = await claimLine();
  assert.equal(bClaim.runId, b);

  assert.equal(await store.redriveRun({ runId: a }), true);
  const waiting = await runRow(a);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.admitted_at, null);
  assert.equal(waiting.advance_at, null);
  assert.equal(await stepCount(a), 0);
  assert.deepEqual((await eventTypes(a)).slice(-2), ["run_redriven", "run_waiting"]);

  await succeed(bClaim);
  assert.notEqual((await runRow(a)).admitted_at, null);
  const aClaim = await claimLine();
  assert.equal(aClaim.runId, a);
  await succeed(aClaim);
  assert.equal((await runRow(a)).status, "succeeded");
});

test("a redriven run takes a free slot straight away", async () => {
  const a = await startLine({ group: "redrive-free" });
  await fail(await claimLine());
  assert.equal(
    (await runRow(a)).admitted_at === null,
    false,
    "a failed run keeps when it was admitted",
  );

  assert.equal(await store.redriveRun({ runId: a }), true);
  const run = await runRow(a);
  assert.notEqual(run.admitted_at, null);
  assert.notEqual(run.advance_at, null);
  assert.deepEqual((await eventTypes(a)).slice(-2), ["run_redriven", "run_admitted"]);
  await succeed(await claimLine());
});

/**
 * The most runs that were ever in progress at once, from when each was admitted
 * until it finished. When an end and a start are the same instant, the end
 * counts first.
 */
function mostInProgress(runs: { admitted_at: Date | null; finished_at: Date | null }[]) {
  const instants = runs.flatMap((r) => [
    { at: r.admitted_at!.getTime(), change: 1 },
    { at: r.finished_at!.getTime(), change: -1 },
  ]);
  instants.sort((a, b) => a.at - b.at || a.change - b.change);
  let current = 0;
  let most = 0;
  for (const { change } of instants) {
    current += change;
    most = Math.max(most, current);
  }
  return most;
}

/** Starts 20 runs of a fixture in one group at once, and waits for the workers to finish them. */
async function runTwenty(workflow: "exclusive" | "paired", input: { group: string; ms?: number }) {
  // Opens the pool's connections first, so the starts below really happen side by side.
  await Promise.all(Array.from({ length: 10 }, () => sql`SELECT pg_sleep(0.05)`.execute(db)));
  const runIds = await Promise.all(
    Array.from({ length: 20 }, () => engine.startRun({ workflow, input })),
  );
  await waitForFinish(runIds);
  return db
    .selectFrom("workflow_runs")
    .select(["status", "admitted_at", "finished_at"])
    .where("id", "in", runIds)
    .execute();
}

test("runs of one group never overlap when the limit is 1", async () => {
  const runs = await runTwenty("exclusive", { group: "overlap-1" });
  assert.ok(runs.every((r) => r.status === "succeeded"));
  assert.equal(mostInProgress(runs), 1);
});

test("a limit of 2 lets two runs of a group overlap, and never three", async () => {
  const runs = await runTwenty("paired", { group: "overlap-2", ms: 100 });
  assert.ok(runs.every((r) => r.status === "succeeded"));
  assert.equal(mostInProgress(runs), 2);
});
