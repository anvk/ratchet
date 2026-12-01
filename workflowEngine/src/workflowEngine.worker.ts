import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { locate } from "./workflowEngine.replay.ts";
import type {
  AdvanceRun,
  Claim,
  Registry,
  StepRunContext,
  WorkflowEngineSettings,
  WorkflowStore,
} from "./workflowEngine.types.ts";

/**
 * Runs one claimed step and records whether it succeeded or failed. The step's
 * code is found by running the workflow up to where it asks for this step, with
 * the results the run had saved when the step was claimed. Either way the run
 * is advanced as the result is recorded. Returns the run's next step if the
 * store handed it straight to this worker.
 */
async function executeStep({
  registry,
  store,
  workerId,
  claim,
  claimNext,
  advance,
}: {
  registry: Registry;
  store: WorkflowStore;
  workerId: string;
  claim: Claim;
  claimNext: boolean;
  advance: AdvanceRun;
}): Promise<Claim | null> {
  // A worker only claims runs of workflows it has, at the version it has.
  const definition = registry.get(claim.workflow)!;
  let output: unknown;
  try {
    const fn = await locate({
      request: { run: definition.run, runId: claim.runId, input: claim.input, steps: claim.saved },
      step: claim.stepName,
    });
    if (!fn) {
      throw new Error(`The code of ${claim.workflow} never asked for step ${claim.stepName}`);
    }
    const stepContext: StepRunContext = {
      runId: claim.runId,
      stepName: claim.stepName,
      idempotencyKey: `${claim.runId}:${claim.stepName}`,
    };
    // Awaited inside the try, so a step that throws before its first await, or
    // returns a plain value, is treated like any other.
    output = await fn(stepContext);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const { recorded } = await store.failStep({ claim, error: message, advance });
    if (recorded) console.log(`[${workerId}] ${claim.stepName} failed: ${message}`);
    else logRefused({ workerId, claim });
    return null;
  }

  const { completed, next } = await store.completeStep({ claim, output, claimNext, advance });
  if (completed) console.log(`[${workerId}] ${claim.stepName} succeeded`);
  else logRefused({ workerId, claim });
  return next;
}

/** Logs a result the store refused because the run finished without the step. */
function logRefused({ workerId, claim }: { workerId: string; claim: Claim }) {
  console.log(`[${workerId}] ${claim.stepName} result refused: its run finished without it`);
}

/**
 * Does a worker's two jobs, one at a time, until stopSignal fires, finishing
 * the step it is on: advancing runs that are marked for it, and claiming and
 * running steps. When there is neither, it waits pollMs and looks again.
 */
export async function runWorker({
  registry,
  store,
  settings,
  advance,
  stopSignal,
  workerId = `${hostname()}-${process.pid}`,
}: {
  registry: Registry;
  store: WorkflowStore;
  settings: WorkflowEngineSettings;
  /** Runs a run's workflow code. See AdvanceRun. */
  advance: AdvanceRun;
  stopSignal: AbortSignal;
  workerId?: string;
}) {
  const { pollMs, errorBackoffMs, claimOrder } = settings;
  const workflows = [...registry.values()];

  /** Waits, but wakes up as soon as the worker is told to stop. */
  const wait = (ms: number) => sleep(ms, undefined, { signal: stopSignal }).catch(() => {});

  console.log(`[${workerId}] pid ${process.pid}, claim order ${claimOrder}`);

  while (!stopSignal.aborted) {
    try {
      // Advancing comes first: it is quick, and it is what makes steps claimable.
      if (await store.advanceRun({ workflows, advance })) continue;
      let claim = await store.claimStep({ workerId, workflows, order: claimOrder });
      if (!claim) {
        await wait(pollMs);
        continue;
      }
      // Sticky workers keep going on the same run, unless they've been told to stop.
      while (claim) {
        const claimNext = claimOrder === "sticky" && !stopSignal.aborted;
        claim = await executeStep({ registry, store, workerId, claim, claimNext, advance });
      }
    } catch (err) {
      console.error(`[${workerId}] loop error:`, err instanceof Error ? err.message : err);
      await wait(errorBackoffMs);
    }
  }

  console.log(`[${workerId}] stopped`);
}
