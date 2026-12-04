import { messageBroker, startWorkers, stopWorkers, store, waitForFinish } from "./harness.ts";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "kysely";
import { createWorkflowEngine, defineWorkflow, type EngineMessage } from "../src/index.ts";
import { createPostgresMessageBroker } from "../src/messageBrokers/postgres/index.ts";
import { db } from "../src/stores/postgres/index.ts";

// No worker processes and no relay of the harness's: the workers here run in
// this process, and the only relay is an orchestrator's.
before(() => startWorkers(0, { relay: false }));
after(() => stopWorkers());

/** Waits until a condition holds, and throws after the deadline. */
async function until(condition: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Condition not met in time");
    await sleep(10);
  }
}

/**
 * Runs a worker and an orchestrator for these workflows in this process, on
 * the real store and broker, and calls `use` once the worker has found nothing
 * and settled into waiting.
 */
async function withWorkerAndOrchestrator(
  workflows: Parameters<typeof createWorkflowEngine>[0]["workflows"],
  use: (engine: ReturnType<typeof createWorkflowEngine>) => Promise<void>,
) {
  const engine = createWorkflowEngine({
    workflows,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000, backoffMs: 300 },
  });
  await engine.sync();
  const worker = engine.runWorker({ workerId: "patient" });
  const orchestrator = engine.runOrchestrator();
  try {
    await sleep(300);
    await use(engine);
  } finally {
    await engine.close();
    await worker;
    await orchestrator;
  }
}

test("what one Postgres broker publishes, another's subscriber receives", async () => {
  const sender = createPostgresMessageBroker();
  const receiver = createPostgresMessageBroker();
  const received: EngineMessage[] = [];
  try {
    await receiver.subscribe((message) => received.push(message));

    await sender.publish({ type: "work_ready" });
    await sender.publish({ type: "run_cancelled", runId: "a-run" });

    await until(() => received.length === 2);
    assert.deepEqual(received, [{ type: "work_ready" }, { type: "run_cancelled", runId: "a-run" }]);
  } finally {
    await sender.close();
    await receiver.close();
  }
});

test("a Postgres broker listens again after its connection is lost, and tells its subscribers to look", async () => {
  const sender = createPostgresMessageBroker();
  const receiver = createPostgresMessageBroker();
  const received: EngineMessage[] = [];
  try {
    await receiver.subscribe((message) => received.push(message));
    const { rows } = await sql<{ killed: boolean }>`
      SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity
      WHERE datname = current_database() AND query = 'LISTEN ratchet_messages'
    `.execute(db);
    assert.equal(rows.length, 1, "the listening connection should be found");

    // Nothing was published: this one is the broker's own, for what it may have missed.
    await until(() => received.length === 1);
    assert.deepEqual(received, [{ type: "work_ready" }]);

    await sender.publish({ type: "work_ready" });
    await until(() => received.length === 2);
  } finally {
    await sender.close();
    await receiver.close();
  }
});

test("a waiting worker runs a new run as soon as the orchestrator relays its message", async () => {
  const told = defineWorkflow({
    name: "broker-told",
    version: "1",
    async run(ctx) {
      await ctx.step("first", () => 1);
      return ctx.step("second", () => 2);
    },
  });
  await withWorkerAndOrchestrator([told], async (engine) => {
    const runId = await engine.startRun({ workflow: "broker-told" });

    // Far sooner than the worker would look by itself.
    await waitForFinish([runId], 2000);
  });
});

test("a waiting worker retries a step once its backoff is over, and not before", async () => {
  let attempts = 0;
  const retried = defineWorkflow({
    name: "broker-retried",
    version: "1",
    run: (ctx) =>
      ctx.step("flaky", () => {
        if (++attempts === 1) throw new Error("Down");
        return attempts;
      }),
  });
  await withWorkerAndOrchestrator([retried], async (engine) => {
    const runId = await engine.startRun({ workflow: "broker-retried" });

    await waitForFinish([runId], 3000);

    const { rows } = await sql<{ waited: number }>`
      SELECT round(extract(epoch from max(at) - min(at)) * 1000)::int AS waited
      FROM events WHERE run_id = ${runId} AND type = 'step_claimed'
    `.execute(db);
    assert.equal(attempts, 2);
    assert.ok(rows[0].waited >= 150, `the retry came after ${rows[0].waited}ms`);
  });
});

test("a step of a cancelled run is told long before its next heartbeat", async () => {
  let started = () => {};
  const stepStarted = new Promise<void>((resolve) => (started = resolve));
  let abortedAt = 0;
  const long = defineWorkflow({
    name: "broker-cancelled",
    version: "1",
    run: (ctx) =>
      ctx.step(
        "long",
        (step) =>
          new Promise<void>((resolve) => {
            step.abortSignal.addEventListener("abort", () => {
              abortedAt = Date.now();
              resolve();
            });
            started();
          }),
        // A heartbeat every 20 seconds.
        { leaseMs: 60_000 },
      ),
  });
  await withWorkerAndOrchestrator([long], async (engine) => {
    const runId = await engine.startRun({ workflow: "broker-cancelled" });
    await stepStarted;

    const cancelledAt = Date.now();
    assert.equal(await engine.cancelRun(runId), true);

    await until(() => abortedAt > 0, 2000);
    assert.ok(abortedAt - cancelledAt < 2000, `told after ${abortedAt - cancelledAt}ms`);
  });
});
