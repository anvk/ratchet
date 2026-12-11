import { canCancel, canRedrive } from "@ratchet/engine";
import { engine } from "./engine.ts";

// #region cancel
export async function cancelOrder(runId: string) {
  const cancelled = await engine.cancelRun(runId);
  // False means the run had already finished, or there is no such run.
  return cancelled ? "Cancelled" : "Too late to cancel";
}
// #endregion cancel

// #region redrive
export async function retryOrder(runId: string) {
  const resumed = await engine.redriveRun(runId);
  return resumed ? "Running again" : "This run can't be resumed";
}
// #endregion redrive

// #region buttons
export async function buttonsFor(runId: string) {
  const run = await engine.getRun(runId);
  if (run === null) return { cancel: false, resume: false };
  return {
    cancel: canCancel(run.status),
    resume: canRedrive(run.status, run.failureReason),
  };
}
// #endregion buttons
