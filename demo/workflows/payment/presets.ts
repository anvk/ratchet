import type { Preset } from "@ratchet/api/types";
import type { PaymentInput } from "./workflow.ts";

/** The scenarios the dashboard offers for the payment workflow. */
export const presets: Preset<PaymentInput>[] = [
  { label: "Random payment", input: {} },
  { label: "Payment clears", input: { forceOutcome: "clear" } },
  { label: "Insufficient funds", input: { forceOutcome: "insufficient-funds" } },
  { label: "Declined by risk score", input: { forceOutcome: "risk-declined" } },
  { label: "Sanctions match", input: { forceOutcome: "sanctions-match" } },
  {
    label: "Risk check overloads its worker",
    input: { forceOutcome: "clear", overloadRisk: true },
  },
];
