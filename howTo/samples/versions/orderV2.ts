import { defineWorkflow } from "@ratchet/engine";
import { chargeCard, reserveStock, sendEmail } from "../services.ts";

interface OrderInput {
  orderId: string;
  email: string;
  amountCents: number;
}

export const order = defineWorkflow<OrderInput>({
  name: "order",
  // Changed: a run that started on "1" couldn't carry on with this code.
  version: "2",
  async run(ctx) {
    const { orderId, email, amountCents } = ctx.input;

    // New, and asked for before steps that old runs have already saved.
    await ctx.step("check-fraud", () => ({ orderId, risky: amountCents > 100_000 }));
    await ctx.step("reserve", () => reserveStock(orderId));
    await ctx.sleep("hold", 60_000);
    // Renamed from "charge".
    await ctx.step("take-payment", (step) =>
      chargeCard({ orderId, amountCents, key: step.idempotencyKey }),
    );
    await ctx.step("ship", () => sendEmail({ to: email, subject: "Your order has shipped" }));
  },
});
