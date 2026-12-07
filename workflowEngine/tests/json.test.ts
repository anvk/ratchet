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
import { after, before, beforeEach, test } from "node:test";
import { createWorkflowEngine, defineWorkflow } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";

/** Hands back its input, a step's output and a signal's payload, as it got them. */
const echo = defineWorkflow({
  name: "json-echo",
  version: "1",
  async run(ctx) {
    const output = await ctx.step("echo", () => null);
    const signal = await ctx.waitForSignal("say", { timeoutMs: 60_000 });
    return { input: ctx.input, output, payload: signal?.payload };
  },
});

const all = [echo];
const advance = advanceFor(all);

// No worker processes: the tests call the store by hand, and give the step the
// output it is to have.
before(() => startWorkers(0));
after(() => stopWorkers());

// So that the one step there is to claim is always the test's own.
beforeEach(async () => {
  await db.deleteFrom("workflow_runs").execute();
});

/**
 * Takes one value through a run four ways: as the run's input, as a step's
 * output, as a signal's payload, and inside the run's output. Returns the run
 * as getRun reads it once it has finished.
 */
async function carry(value: unknown) {
  const runId = await store.startRun({ definition: echo, input: value });
  await advanceAll(all);
  const claim = await store.claimStep({
    workerId: "by-hand",
    workflows: all,
    order: "fair",
    defaults,
  });
  assert.ok(claim, "there should be a step to claim");
  // What JSON keeps of the value: all of it, for every value here but one.
  assert.deepEqual(
    claim.input,
    JSON.parse(JSON.stringify(value)),
    "the worker is handed the input",
  );
  await store.completeStep({ claim, output: value, claimNext: false, defaults, advance });
  await store.sendSignal({ runId, name: "say", payload: value });
  await advanceAll(all);
  const run = await store.getRun({ runId });
  assert.equal(run?.status, "succeeded");
  return run;
}

// Text that happens to read as JSON is the case that goes wrong when a value
// is handed to the database without being made JSON first, and so is an array.
const values: [string, unknown][] = [
  ["text", "plain text"],
  ["empty text", ""],
  ["text that reads as a number", "123"],
  ["text that reads as null", "null"],
  ["text that reads as an object", '{"a":1}'],
  ["text with quotes and a backslash", 'say "hi" \\ bye'],
  ["a whole number", 42],
  ["zero", 0],
  ["a fraction", -1.5],
  ["true", true],
  ["false", false],
  ["an array", [1, "two", [3], { four: 4 }]],
  ["an empty array", []],
  ["an object", { a: { b: [1, null] }, c: "d" }],
  ["an empty object", {}],
];

for (const [label, value] of values) {
  test(`${label} comes back as it was, as input, step output, signal payload and run output`, async () => {
    const run = await carry(value);

    assert.deepEqual(run?.input, value);
    assert.deepEqual(run?.steps[0].output, value);
    assert.deepEqual(run?.steps[1].output, value);
    assert.deepEqual(run?.output, { input: value, output: value, payload: value });
  });
}

test("null comes back as null: as a step's output, a signal's payload and inside the run's output", async () => {
  const run = await carry(null);

  assert.equal(run?.steps[0].output, null);
  assert.equal(run?.steps[1].status, "succeeded", "a null payload is a signal, not a timeout");
  assert.deepEqual(run?.output, { input: null, output: null, payload: null });
});

test("a run started with no input has an empty object", async () => {
  const runId = await store.startRun({ definition: echo });

  assert.deepEqual((await store.getRun({ runId }))?.input, {});
});

test("a step that returns undefined hands the workflow null, and a Date comes back as text", async () => {
  const moment = new Date("2030-01-02T03:04:05.678Z");
  const run = await carry({ nothing: undefined, moment, list: [undefined, moment] });
  const saved = {
    moment: "2030-01-02T03:04:05.678Z",
    list: [null, "2030-01-02T03:04:05.678Z"],
  };

  assert.deepEqual(run?.steps[0].output, saved);
  assert.deepEqual(run?.output, { input: saved, output: saved, payload: saved });

  const bare = await store.startRun({ definition: echo });
  await advanceAll(all);
  const claim = await store.claimStep({
    workerId: "by-hand",
    workflows: all,
    order: "fair",
    defaults,
  });
  await store.completeStep({
    claim: claim!,
    output: undefined,
    claimNext: false,
    defaults,
    advance,
  });
  assert.equal((await store.getRun({ runId: bare }))?.steps[0].output, null);
});

test("a schedule's input comes back as it was, array or text", async () => {
  const engine = createWorkflowEngine({
    workflows: all,
    store: { ...store, close: async () => {} },
    messageBroker,
    settings: { timeoutMs: 60_000 },
  });
  await engine.schedules.create({
    workflow: echo.name,
    name: "list",
    cron: "0 4 * * *",
    input: [1, "two"],
  });
  await engine.schedules.create({
    workflow: echo.name,
    name: "text",
    cron: "0 4 * * *",
    input: "123",
  });
  await engine.schedules.update({ workflow: echo.name, name: "text", input: '{"a":1}' });

  const [list, text] = await engine.schedules.list();

  assert.deepEqual(list.input, [1, "two"]);
  assert.equal(text.input, '{"a":1}');
});
