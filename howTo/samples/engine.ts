import { createWorkflowEngine } from "@ratchet/engine";
import { createPostgresMessageBroker } from "@ratchet/engine/messageBrokers/postgres";
import { createPostgresStore } from "@ratchet/engine/postgres";
import { download } from "./download.ts";
import { importFile, payment } from "./concurrency.ts";
import { report } from "./leases.ts";
import { order, orderWithRefund, reserve } from "./retries.ts";
import { expense, twoApprovals } from "./signals.ts";
import { reminders, trial } from "./sleeps.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

// #region settings
export const engine = createWorkflowEngine({
  workflows: [
    order,
    reserve,
    orderWithRefund,
    report,
    trial,
    reminders,
    expense,
    twoApprovals,
    payment,
    importFile,
    download,
  ],
  store: createPostgresStore(),
  messageBroker: createPostgresMessageBroker(),
  settings: {
    // Required: how long one attempt of a step may take.
    timeoutMs: 60_000,

    // Steps: the values a step gets when it doesn't set its own.
    leaseMs: 30_000,
    maxAttempts: 3,
    backoffMs: 1000,
    maxBackoffMs: 30_000,

    // Workers.
    claimOrder: "sticky",
    closeTimeoutMs: 30_000,
    errorBackoffMs: 1000,

    // The orchestrator.
    relayIntervalMs: 100,
    sweepIntervalMs: 1000,

    // Finished runs are deleted after 30 days. Leave it out to keep them all.
    retentionMs: 30 * DAY_MS,
  },
});
// #endregion settings
