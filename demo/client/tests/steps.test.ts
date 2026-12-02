import assert from "node:assert/strict";
import { test } from "node:test";
import type { OutlineStep, Step } from "@ratchet/api/types";
import { diagramSteps, stepDepths, stepDisplayStatus, unreachedLabel } from "../src/utils/steps.ts";

test("a ready step that has never run is ready", () => {
  assert.equal(stepDisplayStatus({ status: "ready", attempt: 0 }), "ready");
});

test("a ready step that has already run is retrying", () => {
  assert.equal(stepDisplayStatus({ status: "ready", attempt: 1 }), "retrying");
  assert.equal(stepDisplayStatus({ status: "ready", attempt: 3 }), "retrying");
});

test("every other status shows as it is", () => {
  for (const status of ["running", "succeeded", "failed", "skipped"] as const) {
    assert.equal(stepDisplayStatus({ status, attempt: 2 }), status);
  }
});

/** A step row as the API returns it, with only what these tests look at filled in. */
const row = (name: string, status: Step["status"] = "succeeded") =>
  ({ name, title: name, description: null, status, attempt: 1 }) as Step;

const outline: OutlineStep[] = [
  { name: "load", title: "Load", description: null, after: [] },
  { name: "charge", title: "Charge", description: null, after: ["load"] },
  { name: "reserve", title: "Reserve", description: null, after: ["load"] },
  { name: "ship", title: "Ship", description: null, after: ["charge", "reserve"] },
];

test("diagramSteps draws every step in the outline, reached or not", () => {
  const cards = diagramSteps({ outline, steps: [row("load"), row("charge", "running")] });
  assert.deepEqual(
    cards.map((card) => [card.name, card.step?.status]),
    [
      ["load", "succeeded"],
      ["charge", "running"],
      ["reserve", undefined],
      ["ship", undefined],
    ],
  );
});

test("diagramSteps still shows a step the outline doesn't describe, after the step asked for before it", () => {
  const cards = diagramSteps({ outline, steps: [row("load"), row("audit"), row("charge")] });
  const audit = cards.find((card) => card.name === "audit");
  assert.deepEqual(audit?.after, ["load"]);
  assert.equal(audit?.step?.status, "succeeded");
  assert.equal(cards.length, 5);
});

test("diagramSteps with no outline draws the run's steps in a row, in the order it asked", () => {
  const cards = diagramSteps({ outline: [], steps: [row("a"), row("b"), row("c")] });
  assert.deepEqual(
    cards.map((card) => [card.name, card.after]),
    [
      ["a", []],
      ["b", ["a"]],
      ["c", ["b"]],
    ],
  );
});

test("stepDepths puts steps drawn side by side at the same depth", () => {
  assert.deepEqual(Object.fromEntries(stepDepths(outline)), {
    load: 0,
    charge: 1,
    reserve: 1,
    ship: 2,
  });
});

test("stepDepths uses the furthest step followed, and ignores names it doesn't know", () => {
  const uneven = [
    { name: "a", after: [] },
    { name: "b", after: ["a"] },
    { name: "c", after: ["a", "b", "missing"] },
  ];
  assert.deepEqual(Object.fromEntries(stepDepths(uneven)), { a: 0, b: 1, c: 2 });
});

test("a step the run hasn't asked for reads differently once the run is over", () => {
  assert.equal(unreachedLabel(false), "Not reached yet");
  assert.equal(unreachedLabel(true), "Not run");
});
