// Uses a fake store and a fake broker, and the test runner's clock, so these
// need no database and no waiting.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createWorkflowEngine, defineWorkflow } from "../src/index.ts";
import { fakeBroker, fakeStore } from "./fakeStore.ts";

const idle = defineWorkflow({ name: "idle", version: "1", run: async () => null });

/** Lets everything that can run without a timer firing run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Starts a worker that never finds anything to do, with setTimeout under the
 * test's control. `look` is called each time the worker asks the store for a
 * step.
 */
function idleWorker(t: TestContext, look: () => Promise<void> | void) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store } = fakeStore({ workflow: "idle" });
  const { messageBroker, tell } = fakeBroker();
  const engine = createWorkflowEngine({
    workflows: [idle],
    store: {
      ...store,
      async claimStep() {
        await look();
        return null;
      },
    },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  const worker = engine.runWorker({ workerId: "idle" });
  const stop = async () => {
    await engine.close();
    await worker;
  };
  return { tell, stop };
}

test("a worker with nothing to do looks again only when it is told there is work", async (t) => {
  let looks = 0;
  const { tell, stop } = idleWorker(t, () => void looks++);
  await settle();
  assert.equal(looks, 1);

  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(looks, 1, "it has no timer that makes it look this soon");

  tell({ type: "work_ready" });
  await settle();
  assert.equal(looks, 2);
  await stop();
});

test("a worker that is told nothing looks by itself every 30 seconds", async (t) => {
  let looks = 0;
  const { stop } = idleWorker(t, () => void looks++);
  await settle();

  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(looks, 1);

  t.mock.timers.tick(1);
  await settle();
  assert.equal(looks, 2);

  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(looks, 3);
  await stop();
});

test("a message that arrives while a worker is looking makes it look again", async (t) => {
  let looks = 0;
  let finishFirstLook = () => {};
  const firstLook = new Promise<void>((resolve) => (finishFirstLook = resolve));
  const { tell, stop } = idleWorker(t, () => (++looks === 1 ? firstLook : undefined));
  await settle();
  assert.equal(looks, 1);

  // The work this is about may have appeared after the worker's query ran.
  tell({ type: "work_ready" });
  finishFirstLook();
  await settle();

  assert.equal(looks, 2, "the message must not be lost");
  await stop();
});
