import { setTimeout as sleep } from "node:timers/promises";
import type {
  MessageBroker,
  ScheduledRun,
  ScheduleName,
  WorkflowDefinition,
  WorkflowEngineSettings,
  WorkflowStore,
} from "./workflowEngine.types.ts";
import { errorMessage, stepDefaults } from "./workflowEngine.utils.ts";

/**
 * Does the jobs no worker can, until stopSignal fires.
 *
 * Every relayIntervalMs, the relay: the messages the store has saved are
 * handed to the message broker, which is how workers hear there is work. A
 * relay that fails leaves the messages saved, and is tried again after
 * errorBackoffMs.
 *
 * Every sweepIntervalMs:
 *
 * - the lease sweep: each running step whose lease has expired becomes ready
 *   again, so another worker claims it, or fails for good if it has no
 *   attempts left;
 * - schedules: a run is started for each due, unpaused schedule of `workflows`;
 * - retention, if the engine has a retentionMs: runs of `workflows` that
 *   finished longer ago than that are deleted.
 *
 * One of them failing, because the store is unreachable, doesn't skip the
 * others, and all are tried again on the next round.
 *
 * The relay runs beside those rounds, not in them, so a slow sweep never holds
 * a message back.
 *
 * Any number of orchestrators can run at once.
 */
export async function runOrchestrator({
  store,
  messageBroker,
  settings,
  stopSignal,
  workflows,
  scheduledRunFor,
}: {
  store: WorkflowStore;
  messageBroker: MessageBroker;
  settings: WorkflowEngineSettings;
  stopSignal: AbortSignal;
  workflows: WorkflowDefinition[];
  /** Works out a due schedule's run. See WorkflowStore.fireDueSchedules. */
  scheduledRunFor: (schedule: ScheduleName & { input: unknown }) => ScheduledRun;
}) {
  const { sweepIntervalMs, relayIntervalMs, errorBackoffMs, retentionMs } = settings;

  /** Waits, but wakes up as soon as the orchestrator is told to stop. */
  const wait = (ms: number) => sleep(ms, undefined, { signal: stopSignal }).catch(() => {});

  console.log(
    `[orchestrator] relaying messages every ${relayIntervalMs}ms, sweeping expired leases and firing due schedules every ${sweepIntervalMs}ms`,
  );
  if (retentionMs !== undefined) {
    console.log(`[orchestrator] deleting runs ${retentionMs}ms after they finish`);
  }

  /** Hands saved messages to the broker every relayIntervalMs, backing off after a failure. */
  async function relay() {
    while (!stopSignal.aborted) {
      try {
        await store.relayMessages({ publish: (message) => messageBroker.publish(message) });
        await wait(relayIntervalMs);
      } catch (err) {
        console.error("[orchestrator] relay failed:", errorMessage(err));
        await wait(errorBackoffMs);
      }
    }
  }
  const relaying = relay();

  /**
   * Does one of a round's jobs. One that fails is reported and left for the
   * next round, so it never keeps the jobs after it from being done.
   */
  async function attempt(name: string, job: () => Promise<void>) {
    try {
      await job();
    } catch (err) {
      console.error(`[orchestrator] ${name} failed:`, errorMessage(err));
    }
  }

  async function sweepLeases() {
    const swept = await store.sweepExpiredLeases({ defaults: stepDefaults(settings) });
    if (swept > 0) console.log(`[orchestrator] swept ${swept} step(s) with expired leases`);
  }

  async function fireSchedules() {
    const started = await store.fireDueSchedules({
      workflows,
      scheduledRunFor: (schedule) => {
        try {
          return scheduledRunFor(schedule);
        } catch (err) {
          // The store saves the error on the schedule and goes on to the next one.
          console.error(
            `[orchestrator] schedule ${schedule.workflow}/${schedule.name} failed:`,
            errorMessage(err),
          );
          throw err;
        }
      },
    });
    if (started > 0) console.log(`[orchestrator] started ${started} scheduled run(s)`);
  }

  async function deleteOldRuns(retentionMs: number) {
    const deleted = await store.deleteFinishedRuns({ workflows, retentionMs });
    if (deleted > 0) console.log(`[orchestrator] deleted ${deleted} finished run(s)`);
  }

  while (!stopSignal.aborted) {
    await attempt("sweep", sweepLeases);
    await attempt("schedules", fireSchedules);
    if (retentionMs !== undefined) await attempt("retention", () => deleteOldRuns(retentionMs));
    await wait(sweepIntervalMs);
  }
  await relaying;

  console.log("[orchestrator] stopped");
}
