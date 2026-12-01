import type { StepRunContext } from "@ratchet/engine";
import { describeWorkflow } from "../describeWorkflow.ts";
import {
  createSimulation,
  postLedger,
  receivePayment,
  scoreRisk,
  screenSanctions,
  validateAccount,
  type Outcome,
} from "./payment.service.ts";

export interface PaymentInput {
  amountCents?: number;
  /** Force a result instead of leaving it to chance. */
  forceOutcome?: Outcome;
  /** Multiplies waits and simulation size. 0 runs instantly. */
  timeScale?: number;
}

/** Builds the simulation for one step. */
function simulationFor({ step, input }: { step: StepRunContext; input: PaymentInput }) {
  return createSimulation({
    key: `${step.runId}:${step.stepName}`,
    forceOutcome: input.forceOutcome,
    timeScale: input.timeScale,
  });
}

export default describeWorkflow<PaymentInput>({
  name: "payment",
  version: "1",
  title: "Process a payment",
  description:
    "Takes a fake payment through account, risk and sanctions checks, then posts it to the ledger.",
  steps: {
    "receive-payment": {
      title: "Receive payment",
      description: "Accepts the payment request and fixes its amount and accounts.",
    },
    "validate-account": {
      title: "Validate account",
      description: "Checks that the sender has enough funds.",
    },
    "score-risk": {
      title: "Score risk",
      description: "Runs a Monte Carlo simulation and declines payments that score above 85.",
    },
    "screen-sanctions": {
      title: "Screen sanctions",
      description: "Checks both parties against a fake government sanctions list.",
    },
    "post-ledger": {
      title: "Post to ledger",
      description: "Writes matching debit and credit entries.",
    },
  },
  async run(ctx) {
    const { input } = ctx;

    const payment = await ctx.step("receive-payment", (step) =>
      receivePayment({
        paymentId: ctx.runId,
        amountCents: input.amountCents,
        simulation: simulationFor({ step, input }),
      }),
    );

    // Each check throws to decline the payment, which fails the run right
    // there: the steps after it are never asked for.
    await ctx.step("validate-account", (step) =>
      validateAccount({
        amountCents: payment.amountCents,
        simulation: simulationFor({ step, input }),
      }),
    );
    const risk = await ctx.step("score-risk", (step) =>
      scoreRisk({ simulation: simulationFor({ step, input }) }),
    );
    await ctx.step("screen-sanctions", (step) =>
      screenSanctions({ simulation: simulationFor({ step, input }) }),
    );

    await ctx.step("post-ledger", (step) =>
      postLedger({ ...payment, simulation: simulationFor({ step, input }) }),
    );
    return { paymentId: payment.paymentId, amountCents: payment.amountCents, risk: risk.score };
  },
});
