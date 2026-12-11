import { defineWorkflow } from "@ratchet/engine";
import { payExpense, sendEmail } from "./services.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface Approval {
  approved: boolean;
  by: string;
}

// #region wait
export const expense = defineWorkflow<{ expenseId: string; manager: string }>({
  name: "expense",
  version: "1",
  async run(ctx) {
    const { expenseId, manager } = ctx.input;

    await ctx.step("ask-manager", () =>
      sendEmail({ to: manager, subject: `Please review expense ${expenseId}` }),
    );

    // The run stops here, holding no worker, for up to a week.
    const approval = await ctx.waitForSignal<Approval>("approval", { timeoutMs: 7 * DAY_MS });

    // Null means the week passed and nobody answered.
    if (approval === null) return { expenseId, status: "expired" };
    if (!approval.payload.approved) return { expenseId, status: "rejected" };

    await ctx.step("pay", (step) => payExpense({ expenseId, key: step.idempotencyKey }));
    return { expenseId, status: "paid", approvedBy: approval.payload.by };
  },
});
// #endregion wait

// #region twice
export const twoApprovals = defineWorkflow<{ expenseId: string }>({
  name: "two-approvals",
  version: "1",
  async run(ctx) {
    for (const level of ["manager", "finance"]) {
      // Each wait has its own name, and the sender uses the same name.
      const approval = await ctx.waitForSignal<Approval>(`approval-${level}`, {
        timeoutMs: 7 * DAY_MS,
      });
      if (!approval?.payload.approved) return { status: "stopped", at: level };
    }
    return { status: "approved" };
  },
});
// #endregion twice
