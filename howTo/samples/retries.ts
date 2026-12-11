import { defineWorkflow, NonRetryableError, StepFailedError } from "@ratchet/engine";
import { chargeCard, refundCharge, reserveStock } from "./services.ts";

interface OrderInput {
  orderId: string;
  amountCents: number;
}

// #region options
export const order = defineWorkflow<OrderInput>({
  name: "order",
  version: "1",
  async run(ctx) {
    const { orderId, amountCents } = ctx.input;

    // Up to 5 attempts, waiting about 2s, 4s, 8s and 16s between them.
    return ctx.step(
      "charge-card",
      (step) => chargeCard({ orderId, amountCents, key: step.idempotencyKey }),
      { maxAttempts: 5, backoffMs: 2000 },
    );
  },
});
// #endregion options

// #region nonRetryable
export const reserve = defineWorkflow<OrderInput>({
  name: "reserve",
  version: "1",
  async run(ctx) {
    await ctx.step("reserve-stock", async () => {
      const { reserved } = await reserveStock(ctx.input.orderId);
      // Asking again won't put the item back in stock.
      if (!reserved) throw new NonRetryableError("Out of stock");
    });
  },
});
// #endregion nonRetryable

// #region catch
export const orderWithRefund = defineWorkflow<OrderInput>({
  name: "order-with-refund",
  version: "1",
  async run(ctx) {
    const { orderId, amountCents } = ctx.input;

    const charge = await ctx.step("charge-card", (step) =>
      chargeCard({ orderId, amountCents, key: step.idempotencyKey }),
    );

    try {
      await ctx.step("reserve-stock", async () => {
        const { reserved } = await reserveStock(orderId);
        if (!reserved) throw new NonRetryableError("Out of stock");
      });
    } catch (err) {
      // Anything that isn't a step's failure is a bug: let it fail the run.
      if (!(err instanceof StepFailedError)) throw err;

      await ctx.step("refund", (step) =>
        refundCharge({ chargeId: charge.chargeId, key: step.idempotencyKey }),
      );
      return { orderId, status: "refunded", why: err.reason };
    }

    return { orderId, status: "placed" };
  },
});
// #endregion catch
