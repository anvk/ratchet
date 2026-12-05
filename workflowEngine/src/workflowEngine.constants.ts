// Safe to import in a browser: this file only imports types. The client uses
// it through "@ratchet/engine/constants".

import type { FailureReason, WorkflowRunStatus } from "./stores/postgres/db/schema.gen.ts";
import type { WorkflowEngineSettings } from "./workflowEngine.types.ts";

export type {
  FailureReason,
  StepKind,
  StepRunStatus,
  WorkflowRunStatus,
} from "./stores/postgres/db/schema.gen.ts";

// A Record rather than an array: adding a status to the database enum becomes
// a compile error here until it is listed.
const workflowRunStatuses: Record<WorkflowRunStatus, true> = {
  queued: true,
  running: true,
  succeeded: true,
  failed: true,
  cancelled: true,
};

export const WORKFLOW_RUN_STATUSES = Object.keys(workflowRunStatuses) as WorkflowRunStatus[];

/** Statuses a run only leaves if it is redriven. */
export const FINISHED_RUN_STATUSES: readonly WorkflowRunStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
];

/**
 * Failures worth resuming once the cause is fixed: a service that was down, a
 * worker that kept crashing, or a mistake in the workflow's own code. Not
 * non_retryable: asking again won't change a decision.
 */
export const REDRIVABLE_FAILURE_REASONS: readonly FailureReason[] = [
  "attempts_exhausted",
  "lost_worker",
  "unknown_step",
  "nondeterministic",
  "workflow_error",
];

/**
 * How often a worker with nothing to do looks for work without being told.
 * Messages are what wake it; this is for one that was lost, so that the work
 * it was about is late and not stuck.
 */
export const IDLE_LOOK_MS = 30_000;

/**
 * The settings an engine uses for anything createWorkflowEngine isn't given.
 * timeoutMs isn't here: how long a step may take depends on what the steps
 * do, so it must be given.
 */
export const DEFAULT_ENGINE_SETTINGS: Omit<WorkflowEngineSettings, "timeoutMs"> = {
  /** Messages are relayed ten times a second: a worker hears of new work within 100ms. */
  relayIntervalMs: 100,
  /** After an unexpected error, wait a second so a database outage isn't hammered. */
  errorBackoffMs: 1000,
  /** Graceful close waits up to 30s for running steps, like a typical deploy's grace period. */
  closeTimeoutMs: 30_000,
  /** A run stays on one worker from start to finish. */
  claimOrder: "sticky",
  /**
   * A worker that goes 30s without a heartbeat loses its step. Long enough for
   * a busy event loop or a slow database to recover, short enough that a
   * crashed worker's step is picked up within a minute.
   */
  leaseMs: 30_000,
  /** Expired leases are swept every second, so a lost step waits at most a second longer. */
  sweepIntervalMs: 1000,
  /** A step gets 3 tries in all: enough to ride out a blip, few enough to fail fast on a real bug. */
  maxAttempts: 3,
  /** Retries wait about 1s, then 2s, then 4s…, giving a struggling service time to recover. */
  backoffMs: 1000,
  /** No retry waits longer than 30s, so a step with many attempts doesn't stall for minutes. */
  maxBackoffMs: 30_000,
};
