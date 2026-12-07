import type { Preset } from "@ratchet/api/types";
import type { ExpenseInput } from "./workflow.ts";

/** The inputs the dashboard offers for the expense workflow. */
export const presets: Preset<ExpenseInput>[] = [
  { label: "Wait 2 minutes for approval", input: {} },
  { label: "Approval times out after 10 seconds", input: { approvalTimeoutMs: 10_000 } },
  { label: "Sleep a minute before paying", input: { payoutDelayMs: 60_000 } },
];
