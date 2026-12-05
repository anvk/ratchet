import assert from "node:assert/strict";
import { test } from "node:test";
import { advance } from "@ratchet/engine";
import { describeWorkflow } from "../describeWorkflow.ts";

const { definition, labels } = describeWorkflow<{ name: string }>({
  name: "demo",
  version: "1",
  title: "Run a demo",
  description: "Shows the labels.",
  steps: {
    "first-step": { title: "First step", description: "Goes first." },
    "second-step": { title: "Second step", description: "Goes second." },
  },
  async run(ctx) {
    await ctx.step("first-step", () => ({ ok: true }));
    return ctx.step("second-step", () => ({ ok: false }));
  },
});

test("labels hold the workflow's text and one entry per step, by name", () => {
  assert.deepEqual(labels, {
    title: "Run a demo",
    description: "Shows the labels.",
    steps: {
      "first-step": { title: "First step", description: "Goes first." },
      "second-step": { title: "Second step", description: "Goes second." },
    },
  });
});

test("the definition keeps the name, the version and the workflow's code", async () => {
  assert.equal(definition.name, "demo");
  assert.equal(definition.version, "1");
  const decision = await advance({
    run: definition.run,
    runId: "run-1",
    input: { name: "x" },
    steps: { "first-step": { status: "succeeded", output: { ok: true } } },
  });
  assert.deepEqual(decision, {
    kind: "parked",
    requested: [{ kind: "step", name: "second-step", options: {} }],
    waitingOn: ["second-step"],
  });
});

test("the definition has no title, description or step labels", () => {
  assert.equal("title" in definition, false);
  assert.equal("description" in definition, false);
  assert.equal("steps" in definition, false);
});

/** A workflow described with these steps, for the tests of what a step may follow. */
const describedWith = (steps: Record<string, { after?: string[] }>) =>
  describeWorkflow({
    name: "outlined",
    version: "1",
    title: "Run outlined",
    description: "Has an outline.",
    steps: Object.fromEntries(
      Object.entries(steps).map(([name, step]) => [
        name,
        { title: name, description: `Does ${name}.`, ...step },
      ]),
    ),
    run: () => null,
  });

test("labels keep what each step follows", () => {
  const { labels } = describedWith({
    load: {},
    charge: { after: ["load"] },
    reserve: { after: ["load"] },
    ship: { after: ["charge", "reserve"] },
  });
  assert.deepEqual(
    Object.fromEntries(Object.entries(labels.steps).map(([name, step]) => [name, step.after])),
    { load: undefined, charge: ["load"], reserve: ["load"], ship: ["charge", "reserve"] },
  );
});

test("a step can't follow one that isn't described", () => {
  assert.throws(
    () => describedWith({ ship: { after: ["charge"] } }),
    /Workflow outlined: step ship follows charge, which isn't described/,
  );
});

test("steps can't follow each other in a circle", () => {
  assert.throws(
    () => describedWith({ a: { after: ["c"] }, b: { after: ["a"] }, c: { after: ["b"] } }),
    /Workflow outlined: step [abc] follows itself/,
  );
  assert.throws(() => describedWith({ a: { after: ["a"] } }), /step a follows itself/);
});
