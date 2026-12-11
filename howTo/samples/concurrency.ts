import { defineWorkflow } from "@ratchet/engine";
import { chargeCard } from "./services.ts";

interface PaymentInput {
  accountId: string;
  orderId: string;
  amountCents: number;
}

// #region group
export const payment = defineWorkflow<PaymentInput>({
  name: "payment",
  version: "1",
  // Runs for the same account take turns. Runs for different accounts don't wait.
  concurrency: { key: (input) => input.accountId, limit: 1 },
  async run(ctx) {
    const { orderId, amountCents } = ctx.input;
    return ctx.step("charge-card", (step) =>
      chargeCard({ orderId, amountCents, key: step.idempotencyKey }),
    );
  },
});
// #endregion group

// #region optional
export const importFile = defineWorkflow<{ tenant: string; priority: boolean }>({
  name: "import-file",
  version: "1",
  concurrency: {
    // Null puts a run in no group, so it never waits.
    key: (input) => (input.priority ? null : input.tenant),
    // Up to three imports per tenant at once.
    limit: 3,
  },
  async run() {},
});
// #endregion optional
