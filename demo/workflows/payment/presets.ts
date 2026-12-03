import type { Preset } from "@ratchet/api/types";
import type { PaymentInput } from "./workflow.ts";

/** The scenarios the dashboard offers for the payment workflow. */
export const presets: Preset<PaymentInput>[] = [
  { label: "Random payment", input: {} },
  { label: "Payment clears", input: { forceOutcome: "clear" } },
  // Start a few: each waits for the one before it to finish.
  {
    label: "Payments from one account (one at a time)",
    input: { forceOutcome: "clear", account: "acct_shared" },
  },
  { label: "Insufficient funds", input: { forceOutcome: "insufficient-funds" } },
  { label: "Declined by risk score", input: { forceOutcome: "risk-declined" } },
  { label: "Sanctions match", input: { forceOutcome: "sanctions-match" } },
  {
    label: "Risk check overloads its worker",
    input: { forceOutcome: "clear", overloadRisk: true },
  },
  { label: "Flaky sanctions vendor", input: { forceOutcome: "clear", vendorTimeouts: 2 } },
  // The first call gets no answer, so its time limit cuts it off and it is retried.
  { label: "Sanctions vendor hangs", input: { forceOutcome: "clear", vendorHangs: 1 } },
  // Every call times out for half a minute, which outlasts the 4 attempts
  // screen-sanctions gets, so the run gives up. Resume it after that.
  {
    label: "Sanctions vendor down for 30 seconds",
    input: { forceOutcome: "clear", vendorDownMs: 30_000 },
  },
  { label: "Ledger write times out", input: { forceOutcome: "clear", ledgerTimeout: true } },
];
