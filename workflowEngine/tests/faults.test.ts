// What a worker and an orchestrator do when the store fails under them. They
// use a fake store, so these need no database.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createWorkflowEngine, defineWorkflow, type WorkflowStore } from "../src/index.ts";
import { fakeBroker, fakeStore } from "./fakeStore.ts";

const lost = () => Promise.reject(new Error("connection lost"));

/** Waits until check returns true, and throws after two seconds. */
async function until(check: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await sleep(5);
  }
}

test("a worker whose store fails waits errorBackoffMs, tries again, and carries on", async () => {
  const { store, calls } = fakeStore({ workflow: "job" });
  const triedAt: number[] = [];
  const job = defineWorkflow({ name: "job", version: "1", run: (ctx) => ctx.step("job", () => 7) });
  const engine = createWorkflowEngine({
    workflows: [job],
    store: {
      ...store,
      advanceRun: async () => {
        triedAt.push(Date.now());
        if (triedAt.length <= 2) return lost();
        return false;
      },
    },
    messageBroker: fakeBroker().messageBroker,
    settings: { timeoutMs: 60_000, errorBackoffMs: 60 },
  });

  const worker = engine.runWorker({ workerId: "worker" });
  await until(() => calls.completed === 1);
  await engine.close();
  await worker;

  assert.deepEqual(calls.outputs, [7], "the step runs once the store is back");
  assert.ok(triedAt[1] - triedAt[0] >= 55, `second try after ${triedAt[1] - triedAt[0]}ms`);
  assert.ok(triedAt[2] - triedAt[1] >= 55, `third try after ${triedAt[2] - triedAt[1]}ms`);
});

test("a heartbeat that fails doesn't stop its step, and the next one is still sent", async () => {
  const { store, calls } = fakeStore({ workflow: "job", leaseMs: 30 });
  let heartbeats = 0;
  const job = defineWorkflow({
    name: "job",
    version: "1",
    run: (ctx) =>
      ctx.step("job", async (step) => {
        await sleep(100);
        return { toldToStop: step.abortSignal.aborted };
      }),
  });
  const engine = createWorkflowEngine({
    workflows: [job],
    store: {
      ...store,
      extendLease: () => {
        heartbeats++;
        return lost();
      },
    },
    messageBroker: fakeBroker().messageBroker,
    settings: { timeoutMs: 60_000 },
  });

  const worker = engine.runWorker({ workerId: "worker" });
  await until(() => calls.completed === 1);
  await engine.close();
  await worker;

  assert.ok(heartbeats >= 2, `${heartbeats} heartbeats were tried`);
  assert.deepEqual(calls.outputs, [{ toldToStop: false }]);
});

/**
 * Runs an orchestrator for a moment over a fake store with some methods
 * replaced, and returns how many times it called each of its jobs.
 */
async function orchestrate(
  overrides: (
    counts: Record<"sweeps" | "fires" | "deletes" | "relays", number>,
  ) => Partial<WorkflowStore>,
) {
  const counts = { sweeps: 0, fires: 0, deletes: 0, relays: 0 };
  const counting: Partial<WorkflowStore> = {
    sweepExpiredLeases: async () => (counts.sweeps++, 0),
    fireDueSchedules: async () => (counts.fires++, 0),
    deleteFinishedRuns: async () => (counts.deletes++, 0),
    relayMessages: async () => (counts.relays++, 0),
  };
  const job = defineWorkflow({ name: "job", version: "1", run: async () => null });
  const engine = createWorkflowEngine({
    workflows: [job],
    store: { ...fakeStore({ workflow: "job" }).store, ...counting, ...overrides(counts) },
    messageBroker: fakeBroker().messageBroker,
    settings: {
      timeoutMs: 60_000,
      sweepIntervalMs: 5,
      relayIntervalMs: 5,
      errorBackoffMs: 60,
      retentionMs: 3_600_000,
    },
  });
  const orchestrator = engine.runOrchestrator();
  await sleep(150);
  await engine.close();
  await orchestrator;
  return counts;
}

test("an orchestrator whose lease sweep fails still fires schedules and deletes old runs, and sweeps again", async () => {
  const counts = await orchestrate((counts) => ({
    sweepExpiredLeases: () => (counts.sweeps++, lost()),
  }));

  assert.ok(counts.sweeps > 1, `${counts.sweeps} sweeps were tried`);
  assert.ok(counts.fires > 1, `${counts.fires} rounds of schedules`);
  assert.ok(counts.deletes > 1, `${counts.deletes} rounds of retention`);
});

test("an orchestrator whose schedules fail still sweeps leases and deletes old runs, and fires again", async () => {
  const counts = await orchestrate((counts) => ({
    fireDueSchedules: () => (counts.fires++, lost()),
  }));

  assert.ok(counts.fires > 1, `${counts.fires} rounds of schedules were tried`);
  assert.ok(counts.sweeps > 1, `${counts.sweeps} sweeps`);
  assert.ok(counts.deletes > 1, `${counts.deletes} rounds of retention`);
});

test("an orchestrator whose retention fails still sweeps leases and fires schedules, and deletes again", async () => {
  const counts = await orchestrate((counts) => ({
    deleteFinishedRuns: () => (counts.deletes++, lost()),
  }));

  assert.ok(counts.deletes > 1, `${counts.deletes} rounds of retention were tried`);
  assert.ok(counts.sweeps > 1, `${counts.sweeps} sweeps`);
  assert.ok(counts.fires > 1, `${counts.fires} rounds of schedules`);
});

test("a relay that fails is tried again after errorBackoffMs, and the rounds go on meanwhile", async () => {
  const triedAt: number[] = [];
  const counts = await orchestrate(() => ({
    relayMessages: () => {
      triedAt.push(Date.now());
      return lost();
    },
  }));

  assert.ok(triedAt.length >= 2, `${triedAt.length} relays were tried`);
  assert.ok(triedAt.length <= 4, "a failing relay isn't tried every relayIntervalMs");
  assert.ok(triedAt[1] - triedAt[0] >= 55, `second try after ${triedAt[1] - triedAt[0]}ms`);
  assert.ok(counts.sweeps > 5, `${counts.sweeps} sweeps while the relay was failing`);
});
