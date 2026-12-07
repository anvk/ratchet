import type { EngineMessage, MessageBroker, WorkflowStore } from "../src/index.ts";

/**
 * An in-memory WorkflowStore for tests that need no database. It hands out
 * `claims` claims of `workflow`/`step` (the step's name, defaulting to the
 * workflow's), then none, and records everything the engine does with them.
 */
export function fakeStore({
  workflow,
  step = workflow,
  claims = 1,
  leaseMs = 30_000,
  timeoutMs = 60_000,
}: {
  workflow: string;
  step?: string;
  claims?: number;
  /** The lease each claim is given. A worker sends a heartbeat every third of it. */
  leaseMs?: number;
  /** The time limit each claim is given, as the store would work it out. */
  timeoutMs?: number;
}) {
  const calls = {
    claims: 0,
    completed: 0,
    closed: 0,
    /** How many times a worker asked whether it still owns its step. */
    heartbeats: 0,
    /** What the store answers to that. Set it to false to take the step away. */
    owned: true,
    /** The retentionMs of each deleteFinishedRuns call, in order. */
    retentions: [] as number[],
    /** How many schedule methods the engine called on the store. */
    scheduleCalls: 0,
    /** The output of each completeStep call, in order. */
    outputs: [] as unknown[],
    /** The error and final of each failStep call, in order. */
    failures: [] as { error: string; final: string | null }[],
  };
  const store: WorkflowStore = {
    getRun: async () => null,
    startRun: async () => "run",
    advanceRun: async () => false,
    async claimStep({ workerId }) {
      if (calls.claims === claims) return null;
      calls.claims++;
      return {
        stepRunId: `step-run-${calls.claims}`,
        stepName: step,
        attempt: 1,
        leaseMs,
        timeoutMs,
        workerId,
        runId: "run",
        workflow,
        input: {},
        saved: { [step]: { status: "open" } },
      };
    },
    completeStep: async ({ output }) => {
      calls.completed++;
      calls.outputs.push(output);
      return { completed: true, next: null };
    },
    failStep: async ({ error, final }) => {
      calls.failures.push({ error, final });
      return { recorded: true, retryInMs: null, failureReason: "non_retryable" };
    },
    extendLease: async () => {
      calls.heartbeats++;
      return calls.owned;
    },
    sweepExpiredLeases: async () => 0,
    deleteFinishedRuns: async ({ retentionMs }) => {
      calls.retentions.push(retentionMs);
      return 0;
    },
    redriveRun: async () => false,
    cancelRun: async () => false,
    sendSignal: async () => false,
    listSchedules: async () => [],
    createSchedule: async () => {
      calls.scheduleCalls++;
      return true;
    },
    updateSchedule: async () => {
      calls.scheduleCalls++;
      return true;
    },
    deleteSchedule: async () => {
      calls.scheduleCalls++;
      return true;
    },
    setSchedulePaused: async () => {
      calls.scheduleCalls++;
      return true;
    },
    fireDueSchedules: async () => 0,
    relayMessages: async () => 0,
    close: async () => {
      calls.closed++;
    },
  };
  return { store, calls };
}

/**
 * An in-memory MessageBroker for tests that need no database. It delivers
 * what is published to its subscribers in this process, and `tell` delivers a
 * message as if one had been published.
 */
export function fakeBroker() {
  const listeners = new Set<(message: EngineMessage) => void>();
  const tell = (message: EngineMessage) => listeners.forEach((listener) => listener(message));
  const messageBroker: MessageBroker = {
    publish: async (message) => tell(message),
    subscribe: async (listener) => void listeners.add(listener),
    close: async () => {},
  };
  return { messageBroker, tell };
}
