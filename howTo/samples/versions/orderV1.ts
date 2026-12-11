import { defineWorkflow } from "@ratchet/engine";
import { chargeCard, reserveStock, sendEmail } from "../services.ts";

interface OrderInput {
  orderId: string;
  email: string;
  amountCents: number;
}

export const order = defineWorkflow<OrderInput>({
  name: "order",
  version: "1",
  async run(ctx) {
    const { orderId, email, amountCents } = ctx.input;

    await ctx.step("reserve", () => reserveStock(orderId));
    await ctx.sleep("hold", 60_000);
    await ctx.step("charge", (step) =>
      chargeCard({ orderId, amountCents, key: step.idempotencyKey }),
    );
    await ctx.step("ship", () => sendEmail({ to: email, subject: "Your order has shipped" }));
  },
});
