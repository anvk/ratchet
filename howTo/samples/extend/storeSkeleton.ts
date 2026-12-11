import type { WorkflowStore } from "@ratchet/engine";

const todo = (): never => {
  throw new Error("Not written yet");
};

/** Every method a store has, grouped by who calls it. */
export function createMyStore(): WorkflowStore {
  return {
    // Whatever starts and manages runs.
    startRun: todo,
    getRun: todo,
    cancelRun: todo,
    redriveRun: todo,
    sendSignal: todo,

    // Workers.
    advanceRun: todo,
    claimStep: todo,
    extendLease: todo,
    completeStep: todo,
    failStep: todo,

    // The orchestrator.
    sweepExpiredLeases: todo,
    relayMessages: todo,
    fireDueSchedules: todo,
    deleteFinishedRuns: todo,

    // Schedules.
    listSchedules: todo,
    createSchedule: todo,
    updateSchedule: todo,
    deleteSchedule: todo,
    setSchedulePaused: todo,

    close: todo,
  };
}
