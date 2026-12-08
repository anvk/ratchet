import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { IDLE_LOOK_MS } from "./workflowEngine.constants.ts";
import { NonRetryableError } from "./workflowEngine.errors.ts";
import { locate } from "./workflowEngine.replay.ts";
import type {
  AdvanceRun,
  Claim,
  MessageBroker,
  Registry,
  StepDefaults,
  StepRunContext,
  WorkflowEngineSettings,
  WorkflowStore,
} from "./workflowEngine.types.ts";
import { stepDefaults } from "./workflowEngine.utils.ts";

/**
 * Renews a claim's lease every third of it, until stopped. If a renewal finds
 * that this worker no longer owns the step, `signal` fires and renewals stop.
 * `now` sends one without waiting for its turn.
 */
function startHeartbeat({
  store,
  workerId,
  claim,
}: {
  store: WorkflowStore;
  workerId: string;
  claim: Claim;
}) {
  const leaseLost = new AbortController();
  const beat = () => {
    store
      .extendLease(claim)
      .then((owned) => {
        if (owned || leaseLost.signal.aborted) return;
        console.log(
          `[${workerId}] ${claim.stepName} is no longer this worker's (attempt ${claim.attempt})`,
        );
        clearInterval(timer);
        leaseLost.abort();
      })
      // A failed renewal isn't fatal: the next one may work. If they all fail,
      // the lease expires and the orchestrator gives the step to another worker.
      .catch((err) => console.error(`[${workerId}] heartbeat failed:`, err));
  };
  const timer = setInterval(beat, claim.leaseMs / 3);
  return { signal: leaseLost.signal, now: beat, stop: () => clearInterval(timer) };
}

/**
 * The step a worker is running, if it is running one: its run, and how to send
 * its heartbeat at once. A worker runs one step at a time.
 */
interface RunningStep {
  current?: { runId: string; heartbeatNow: () => void };
}

/**
 * Starts the clock on one attempt. `signal` fires once `timeoutMs` has passed,
 * unless stopped first.
 */
function startTimeout(timeoutMs: number) {
  const timedOut = new AbortController();
  const timer = setTimeout(() => timedOut.abort(), timeoutMs);
  return { signal: timedOut.signal, stop: () => clearTimeout(timer) };
}

/**
 * Runs one claimed step, sending heartbeats while it runs, and records whether
 * it succeeded or failed. The step's code is found by running the workflow up
 * to where it asks for this step, with the results the run had saved when the
 * step was claimed. A NonRetryableError fails the step for good; any other
 * error is retried while it has attempts left. An attempt that runs past the
 * claim's `timeoutMs` is no longer waited for: its abortSignal fires and the
 * attempt fails like one that threw. When the step succeeds or fails
 * for good, the run is advanced as the result is recorded. While the step's
 * function is waited for, the step is in `running`. Returns the run's next
 * step if the store handed it straight to this worker.
 */
async function executeStep({
  registry,
  store,
  workerId,
  claim,
  running,
  claimNext,
  defaults,
  advance,
}: {
  registry: Registry;
  store: WorkflowStore;
  workerId: string;
  claim: Claim;
  running: RunningStep;
  /** Whether to take the run's next step. Asked when the result is saved, not before the step runs. */
  claimNext: () => boolean;
  defaults: StepDefaults;
  advance: AdvanceRun;
}): Promise<Claim | null> {
  // A worker only claims runs of workflows it has, at the version it has.
  const definition = registry.get(claim.workflow)!;
  const fn = await locate({
    request: { run: definition.run, runId: claim.runId, input: claim.input, steps: claim.saved },
    step: claim.stepName,
  });
  if (!fn) {
    // Retrying can't help: this code doesn't ask for the step on the path the run has taken.
    await store.failStep({
      claim,
      error: `The code of ${claim.workflow} never asked for step ${claim.stepName}`,
      final: "unknown_step",
      defaults,
      advance,
    });
    return null;
  }

  const heartbeat = startHeartbeat({ store, workerId, claim });
  const timeout = startTimeout(claim.timeoutMs);
  running.current = { runId: claim.runId, heartbeatNow: heartbeat.now };
  /** Called once the step's function is no longer waited for. */
  const stopWatching = () => {
    heartbeat.stop();
    timeout.stop();
    running.current = undefined;
  };
  let output: unknown;
  try {
    const stepContext: StepRunContext = {
      runId: claim.runId,
      stepName: claim.stepName,
      attempt: claim.attempt,
      idempotencyKey: `${claim.runId}:${claim.stepName}`,
      abortSignal: AbortSignal.any([heartbeat.signal, timeout.signal]),
    };
    // Called through a promise, so a step that throws before its first await,
    // or returns a plain value, is treated like any other.
    const attempt = Promise.resolve().then(() => fn(stepContext));
    // A timed-out attempt is no longer waited for, so nothing else would catch
    // what it throws later.
    attempt.catch(() => {});
    const expired = new Promise<never>((_, reject) => {
      timeout.signal.addEventListener(
        "abort",
        () => reject(new Error(`Timed out after ${claim.timeoutMs}ms`)),
        { once: true },
      );
    });
    output = await Promise.race([attempt, expired]);
  } catch (err) {
    stopWatching();
    const message = err instanceof Error ? err.message : String(err);
    const { recorded, retryInMs, failureReason } = await store.failStep({
      claim,
      error: message,
      final: err instanceof NonRetryableError ? "non_retryable" : null,
      defaults,
      advance,
    });
    if (!recorded) logRefused({ workerId, claim });
    else if (failureReason) {
      console.log(`[${workerId}] ${claim.stepName} failed (${failureReason}): ${message}`);
    } else {
      console.log(
        `[${workerId}] ${claim.stepName} attempt ${claim.attempt} failed: ${message} (retrying in ${retryInMs}ms)`,
      );
    }
    return null;
  }
  stopWatching();

  const { completed, next } = await store.completeStep({
    claim,
    output,
    claimNext: claimNext(),
    defaults,
    advance,
  });
  if (completed) console.log(`[${workerId}] ${claim.stepName} succeeded`);
  else logRefused({ workerId, claim });
  return next;
}

/** Logs a result the store refused because the step is no longer this worker's. */
function logRefused({ workerId, claim }: { workerId: string; claim: Claim }) {
  console.log(
    `[${workerId}] ${claim.stepName} result refused: attempt ${claim.attempt} no longer owns the step`,
  );
}

/**
 * Lets a worker with nothing to do wait until it is told there is work.
 *
 * `told` is called for each message. `forget` is called just before the worker
 * looks for work, and `wait` once it has found none. A message that arrives
 * while it is looking may be about work the look missed, so it isn't
 * forgotten: `wait` then returns at once and the worker looks again.
 */
function createWakeUp(stopSignal: AbortSignal) {
  let heard = false;
  let wake: (() => void) | undefined;
  stopSignal.addEventListener("abort", () => wake?.(), { once: true });
  return {
    told() {
      heard = true;
      wake?.();
    },
    forget() {
      heard = false;
    },
    /** Waits to be told, for at most `ms`, or until the worker is told to stop. */
    async wait(ms: number) {
      if (heard || stopSignal.aborted) return;
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, ms);
      });
      clearTimeout(timer);
      wake = undefined;
    },
  };
}

/**
 * Does a worker's two jobs, one at a time, until stopSignal fires, finishing
 * the step it is on: advancing runs that are marked for it, and claiming and
 * running steps. When there is neither, it waits to be told `work_ready`
 * through the message broker. A message can be lost, so it also looks by
 * itself every IDLE_LOOK_MS.
 *
 * A `run_cancelled` message about the run whose step it is running makes it
 * send that step's heartbeat at once. The heartbeat is what finds the step is
 * no longer this worker's and fires its abortSignal; the message only saves
 * the wait for the next one.
 */
export async function runWorker({
  registry,
  store,
  messageBroker,
  settings,
  advance,
  stopSignal,
  workerId = `${hostname()}-${process.pid}`,
}: {
  registry: Registry;
  store: WorkflowStore;
  messageBroker: MessageBroker;
  settings: WorkflowEngineSettings;
  /** Runs a run's workflow code. See AdvanceRun. */
  advance: AdvanceRun;
  stopSignal: AbortSignal;
  workerId?: string;
}) {
  const { errorBackoffMs, claimOrder } = settings;
  const defaults = stepDefaults(settings);
  const workflows = [...registry.values()];

  /** Waits, but wakes up as soon as the worker is told to stop. */
  const wait = (ms: number) => sleep(ms, undefined, { signal: stopSignal }).catch(() => {});

  const wakeUp = createWakeUp(stopSignal);
  const running: RunningStep = {};
  await messageBroker.subscribe((message) => {
    if (message.type === "work_ready") wakeUp.told();
    else if (message.runId === running.current?.runId) running.current.heartbeatNow();
  });

  console.log(`[${workerId}] pid ${process.pid}, claim order ${claimOrder}`);

  while (!stopSignal.aborted) {
    try {
      wakeUp.forget();
      // Advancing comes first: it is quick, and it is what makes steps claimable.
      if (await store.advanceRun({ workflows, advance })) continue;
      let claim = await store.claimStep({ workerId, workflows, order: claimOrder, defaults });
      if (!claim) {
        await wakeUp.wait(IDLE_LOOK_MS);
        continue;
      }
      // Sticky workers keep going on the same run, unless they've been told to
      // stop. That is asked when a step's result is saved, so a worker told to
      // stop while its step runs doesn't take another.
      const claimNext = () => claimOrder === "sticky" && !stopSignal.aborted;
      while (claim) {
        claim = await executeStep({
          registry,
          store,
          workerId,
          claim,
          running,
          claimNext,
          defaults,
          advance,
        });
      }
    } catch (err) {
      console.error(`[${workerId}] loop error:`, err instanceof Error ? err.message : err);
      await wait(errorBackoffMs);
    }
  }

  console.log(`[${workerId}] stopped`);
}
