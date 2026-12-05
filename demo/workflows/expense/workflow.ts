// A workflow that spends most of its time waiting: for a person, and then for
// the clock. No worker is held during either.

import { setTimeout as pause } from "node:timers/promises";
import { describeWorkflow } from "../describeWorkflow.ts";

export interface ExpenseInput {
  employee?: string;
  amountCents?: number;
  /** How long to wait for the approval before escalating. Two minutes by default. */
  approvalTimeoutMs?: number;
  /** How long an approved expense waits before it is paid. Ten seconds by default. */
  payoutDelayMs?: number;
  /** Multiplies the time the steps take. Tests use 0 to run instantly. */
  timeScale?: number;
}

export default describeWorkflow<ExpenseInput>({
  name: "expense",
  version: "1",
  title: "Approve an expense",
  description:
    "Waits for a signal that approves the expense, then sleeps before paying it. With no approval in time, it escalates.",
  steps: {
    "submit-expense": {
      title: "Submit expense",
      description: "Records the expense and asks for approval.",
    },
    approved: {
      title: "Wait for approval",
      description: "Waits for the `approved` signal, for as long as the input's time limit.",
      after: ["submit-expense"],
    },
    "wait-for-payout": {
      title: "Wait for payout",
      description: "Sleeps before paying an approved expense.",
      after: ["approved"],
    },
    "pay-expense": {
      title: "Pay expense",
      description: "Pretends to pay the employee.",
      after: ["wait-for-payout"],
    },
    escalate: {
      title: "Escalate",
      description: "Tells someone else, because the approval didn't come in time.",
      after: ["approved"],
    },
  },
  async run(ctx) {
    const scale = ctx.input.timeScale ?? 1;
    const expense = await ctx.step("submit-expense", async () => {
      await pause(1000 * scale);
      return {
        employee: ctx.input.employee ?? "ada",
        amountCents: ctx.input.amountCents ?? 4200,
      };
    });

    const approval = await ctx.waitForSignal("approved", {
      timeoutMs: ctx.input.approvalTimeoutMs ?? 120_000,
    });
    if (approval === null) {
      await ctx.step("escalate", async () => {
        await pause(1000 * scale);
        return { toldManagerOf: expense.employee };
      });
      return { ...expense, outcome: "escalated" };
    }

    await ctx.sleep("wait-for-payout", ctx.input.payoutDelayMs ?? 10_000);
    await ctx.step("pay-expense", async () => {
      await pause(1000 * scale);
      return { paidCents: expense.amountCents };
    });
    return { ...expense, outcome: "paid", approval: approval.payload };
  },
});
