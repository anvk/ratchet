// The expense workflow's paths, replayed against what a run would have saved.
// Replaying runs no step and waits for nothing, so these need no database.

import assert from "node:assert/strict";
import { test } from "node:test";
import { advance, type SavedStep } from "@ratchet/engine";
import expense from "../expense/workflow.ts";

const submitted: SavedStep = {
  status: "succeeded",
  output: { employee: "ada", amountCents: 4200 },
};

const replay = (steps: Record<string, SavedStep>, input = {}) =>
  advance({ run: expense.definition.run, runId: "run-1", input, steps });

test("after submitting, the workflow waits for the approved signal, with the input's time limit", async () => {
  assert.deepEqual(await replay({ "submit-expense": submitted }, { approvalTimeoutMs: 5000 }), {
    kind: "parked",
    requested: [{ kind: "wait", name: "approved", timeoutMs: 5000 }],
    waitingOn: ["approved"],
  });
});

test("an approved expense sleeps before it is paid, and returns the signal's payload", async () => {
  const approved: SavedStep = { status: "received", payload: { from: "dashboard" } };
  assert.deepEqual(await replay({ "submit-expense": submitted, approved }), {
    kind: "parked",
    requested: [{ kind: "sleep", name: "wait-for-payout", ms: 10_000 }],
    waitingOn: ["wait-for-payout"],
  });

  const paid = await replay({
    "submit-expense": submitted,
    approved,
    "wait-for-payout": { status: "slept" },
    "pay-expense": { status: "succeeded", output: { paidCents: 4200 } },
  });
  assert.deepEqual(paid, {
    kind: "completed",
    output: {
      employee: "ada",
      amountCents: 4200,
      outcome: "paid",
      approval: { from: "dashboard" },
    },
  });
});

test("an approval that doesn't come in time escalates, and nothing is paid", async () => {
  const approved: SavedStep = { status: "timed_out" };
  assert.deepEqual(await replay({ "submit-expense": submitted, approved }), {
    kind: "parked",
    requested: [{ kind: "step", name: "escalate", options: {} }],
    waitingOn: ["escalate"],
  });

  const escalated = await replay({
    "submit-expense": submitted,
    approved,
    escalate: { status: "succeeded", output: { toldManagerOf: "ada" } },
  });
  assert.deepEqual(escalated, {
    kind: "completed",
    output: { employee: "ada", amountCents: 4200, outcome: "escalated" },
  });
});

test("every name the workflow asks for is described for the dashboard", () => {
  assert.deepEqual(Object.keys(expense.labels.steps).sort(), [
    "approved",
    "escalate",
    "pay-expense",
    "submit-expense",
    "wait-for-payout",
  ]);
});
