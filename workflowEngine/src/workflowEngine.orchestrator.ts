import { setTimeout as sleep } from "node:timers/promises";
import type {
  ScheduledRun,
  ScheduleName,
  WorkflowDefinition,
  WorkflowEngineSettings,
  WorkflowStore,
} from "./workflowEngine.types.ts";
import { stepDefaults } from "./workflowEngine.utils.ts";

/**
 * Does the jobs no worker can, until stopSignal fires. Every sweepIntervalMs:
 *
 * - the lease sweep: each running step whose lease has expired becomes ready
 *   again, so another worker claims it, or fails for good if it has no
 *   attempts left;
 * - schedules: a run is started for each due, unpaused schedule of `workflows`.
 *
 * Either failing, because the store is unreachable, doesn't skip the other,
 * and both are tried again on the next round.
 *
 * Any number of orchestrators can run at once.
 */
export async function runOrchestrator({
  store,
  settings,
  stopSignal,
  workflows,
  scheduledRunFor,
}: {
  store: WorkflowStore;
  settings: WorkflowEngineSettings;
  stopSignal: AbortSignal;
  workflows: WorkflowDefinition[];
  /** Works out a due schedule's run. See WorkflowStore.fireDueSchedules. */
  scheduledRunFor: (schedule: ScheduleName & { input: unknown }) => ScheduledRun;
}) {
  const { sweepIntervalMs } = settings;

  /** Waits, but wakes up as soon as the orchestrator is told to stop. */
  const wait = (ms: number) => sleep(ms, undefined, { signal: stopSignal }).catch(() => {});

  console.log(
    `[orchestrator] sweeping expired leases and firing due schedules every ${sweepIntervalMs}ms`,
  );

  while (!stopSignal.aborted) {
    try {
      const swept = await store.sweepExpiredLeases({ defaults: stepDefaults(settings) });
      if (swept > 0) {
        console.log(`[orchestrator] swept ${swept} step(s) with expired leases`);
      }
    } catch (err) {
      console.error("[orchestrator] sweep failed:", err instanceof Error ? err.message : err);
    }
    try {
      const started = await store.fireDueSchedules({ workflows, scheduledRunFor });
      if (started > 0) console.log(`[orchestrator] started ${started} scheduled run(s)`);
    } catch (err) {
      console.error("[orchestrator] schedules failed:", err instanceof Error ? err.message : err);
    }
    await wait(sweepIntervalMs);
  }

  console.log("[orchestrator] stopped");
}
