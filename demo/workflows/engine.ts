import { createWorkflowEngine } from "@ratchet/engine";
import { createPostgresStore } from "@ratchet/engine/postgres";
import { workflows } from "./index.ts";

// This app's engine: which workflows it runs, where state lives, and how it behaves.
export const engine = createWorkflowEngine({
  workflows,
  store: createPostgresStore(),
  settings: {
    pollMs: 250,
    errorBackoffMs: 1000,
    closeTimeoutMs: 30_000,
    // "sticky" | "fair" | "oldest-run-first". Restart workers after changing it.
    claimOrder: "sticky",
    // Steps can set their own leaseMs; this is the default.
    leaseMs: 30_000,
    sweepIntervalMs: 1000,
    // Steps can set their own maxAttempts and backoffMs; these are the defaults.
    maxAttempts: 3,
    backoffMs: 1000,
    maxBackoffMs: 30_000,
    // Required. Steps can set their own timeoutMs; this is the limit for the rest.
    timeoutMs: 60_000,
  },
});
