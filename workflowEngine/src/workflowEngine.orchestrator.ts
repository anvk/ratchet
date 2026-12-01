import { setTimeout as sleep } from "node:timers/promises";
import type { WorkflowEngineSettings, WorkflowStore } from "./workflowEngine.types.ts";

/**
 * Looks after steps whose worker has gone silent, until stopSignal fires.
 * Every sweepIntervalMs it makes each running step whose lease has expired
 * ready again, so another worker claims it. A sweep that fails, because the
 * store is unreachable, is tried again on the next round.
 *
 * Any number of orchestrators can run at once.
 */
export async function runOrchestrator({
  store,
  settings,
  stopSignal,
}: {
  store: WorkflowStore;
  settings: WorkflowEngineSettings;
  stopSignal: AbortSignal;
}) {
  const { sweepIntervalMs } = settings;

  /** Waits, but wakes up as soon as the orchestrator is told to stop. */
  const wait = (ms: number) => sleep(ms, undefined, { signal: stopSignal }).catch(() => {});

  console.log(`[orchestrator] sweeping expired leases every ${sweepIntervalMs}ms`);

  while (!stopSignal.aborted) {
    try {
      const swept = await store.sweepExpiredLeases();
      if (swept > 0) {
        console.log(`[orchestrator] made ${swept} step(s) with expired leases ready again`);
      }
    } catch (err) {
      console.error("[orchestrator] sweep failed:", err instanceof Error ? err.message : err);
    }
    await wait(sweepIntervalMs);
  }

  console.log("[orchestrator] stopped");
}
