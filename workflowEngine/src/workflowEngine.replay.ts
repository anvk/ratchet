import { setImmediate as nextTurn } from "node:timers/promises";
import { NonRetryableError, StepFailedError } from "./workflowEngine.errors.ts";
import { errorMessage } from "./workflowEngine.utils.ts";
import type {
  Asked,
  Decision,
  ReplayRequest,
  SavedStep,
  StepFunction,
  StepOptions,
  WaitOptions,
  WorkflowContext,
} from "./workflowEngine.types.ts";

// Runs a workflow written as a function against the results its run has
// already saved. Nothing here touches a store or a worker: it takes a plain
// description of what is saved and returns a plain description of what the
// function did.
//
// A workflow function is run again from the top each time. A step whose result
// is saved hands that result back at once, without running, a sleep whose
// time has passed is over at once, and a wait that is over hands back how it
// ended, so the function moves straight to the first thing it doesn't have yet.

/** A promise that never settles, for something this replay has no result for. */
const never = <T>() => new Promise<T>(() => {});

/** Which of the three a saved status belongs to. */
const KIND_OF: Record<SavedStep["status"], Asked["kind"]> = {
  succeeded: "step",
  failed: "step",
  open: "step",
  sleeping: "sleep",
  slept: "sleep",
  waiting: "wait",
  received: "wait",
  timed_out: "wait",
};

/**
 * Runs the function as far as it goes on what is saved. Returns every step,
 * sleep and wait it asked for, in order, any name it used twice or left empty,
 * any name saved as another kind, and how it ended, if it did. `onAsk` is called
 * as each step is asked for, with its code.
 */
async function replay<Input>({
  request,
  onAsk,
}: {
  request: ReplayRequest<Input>;
  onAsk?: (asked: { name: string; fn: StepFunction }) => void;
}) {
  const { run, runId, input, steps } = request;
  const asked = new Map<string, Asked>();
  const usedTwice = new Set<string>();
  /** Asked for as one of step, sleep and wait, and saved as another. */
  const otherKind = new Set<string>();
  let unnamed = false;

  /**
   * Notes a name the function asked for, and returns whether it can be used.
   * A missing or repeated name is reported once the function has gone as far
   * as it can, whatever it does with the promise it gets, so catching can't
   * hide the mistake.
   */
  const note = (ask: Asked): boolean => {
    if (typeof ask.name !== "string" || ask.name.trim() === "") {
      unnamed = true;
      return false;
    }
    if (asked.has(ask.name)) {
      usedTwice.add(ask.name);
      return false;
    }
    asked.set(ask.name, ask);
    return true;
  };
  /**
   * What is saved under the name of something just asked for. Undefined if
   * nothing is, or if it is saved as another kind, which is noted.
   */
  const savedFor = ({ kind, name }: Asked) => {
    // Own-property check: a step may be named like something every object has.
    const saved = Object.hasOwn(steps, name) ? steps[name] : undefined;
    if (saved && KIND_OF[saved.status] !== kind) {
      otherKind.add(name);
      return undefined;
    }
    return saved;
  };

  const ctx: WorkflowContext<Input> = {
    runId,
    input,
    step<Output>(name: string, fn: StepFunction<Output>, options: StepOptions = {}) {
      const ask: Asked = { kind: "step", name, options };
      if (!note(ask)) return never<Output>();
      onAsk?.({ name, fn });

      const saved = savedFor(ask);
      if (saved?.status === "succeeded") return Promise.resolve(saved.output as Output);
      if (saved?.status === "failed") {
        const failed = Promise.reject<Output>(
          new StepFailedError({ step: name, reason: saved.reason, message: saved.error }),
        );
        // The function may ask for a step and only wait for it later, or never.
        // Without this, Node would treat the rejection as unhandled meanwhile.
        failed.catch(() => {});
        return failed;
      }
      return never<Output>();
    },
    sleep(name: string, ms: number) {
      const ask: Asked = { kind: "sleep", name, ms };
      if (!note(ask)) return never<void>();
      return savedFor(ask)?.status === "slept" ? Promise.resolve() : never<void>();
    },
    waitForSignal<Payload>(name: string, options: WaitOptions) {
      type Outcome = { payload: Payload } | null;
      // The type requires options; a caller that isn't type-checked may leave
      // them out, and is told so with the other problems.
      const ask: Asked = { kind: "wait", name, timeoutMs: options?.timeoutMs };
      if (!note(ask)) return never<Outcome>();

      const saved = savedFor(ask);
      if (saved?.status === "received") {
        return Promise.resolve<Outcome>({ payload: saved.payload as Payload });
      }
      if (saved?.status === "timed_out") return Promise.resolve<Outcome>(null);
      return never<Outcome>();
    },
  };

  let outcome: { ok: true; output: unknown } | { ok: false; error: unknown } | undefined;
  // Called through a promise, so a function that throws before its first
  // await, or isn't async at all, is treated like any other.
  void Promise.resolve()
    .then(() => run(ctx))
    .then(
      (output) => (outcome = { ok: true, output }),
      (error: unknown) => (outcome = { ok: false, error }),
    );

  // Saved results are promises that have already settled, so the function
  // moves through them in microtasks, all of which run before the next turn of
  // the event loop. After one turn it has either finished or is waiting on
  // something that isn't saved.
  await nextTurn();

  return { asked, usedTwice: [...usedTwice], otherKind: [...otherKind], unnamed, outcome };
}

/** What is wrong with what a step, sleep or wait was asked for with, as messages. Empty if nothing is. */
function problemsWith(ask: Asked): string[] {
  const { name } = ask;
  if (ask.kind === "wait") {
    const { timeoutMs } = ask;
    return Number.isSafeInteger(timeoutMs) && timeoutMs > 0
      ? []
      : [`Wait ${name} needs a whole, positive timeoutMs`];
  }
  if (ask.kind === "sleep") {
    // Safe: a number this size is still a date Postgres can hold.
    return Number.isSafeInteger(ask.ms) && ask.ms >= 0
      ? []
      : [`Sleep ${name} needs a whole ms of 0 or more`];
  }
  const { options } = ask;
  const problems: string[] = [];
  const wholeAndAtLeast = (value: number | undefined, least: number) =>
    value === undefined || (Number.isInteger(value) && value >= least);
  for (const key of ["leaseMs", "maxAttempts", "timeoutMs"] as const) {
    if (!wholeAndAtLeast(options[key], 1)) {
      problems.push(`Step ${name} needs a whole, positive ${key}`);
    }
  }
  if (!wholeAndAtLeast(options.backoffMs, 0)) {
    problems.push(`Step ${name} needs a whole backoffMs of 0 or more`);
  }
  return problems;
}

/**
 * Runs a workflow function against what its run has saved and says what it
 * did: finished, failed, or which steps, sleeps and signals it is waiting for.
 * Runs no step.
 *
 * It also checks the function against the rules replaying depends on, and
 * fails the run with `nondeterministic` when one is broken:
 *
 * - Every step, sleep and wait the run has saved must be asked for again, as
 *   what it was. One that isn't means the function took a different path this time:
 *   its code changed under the run, or it decided on something that isn't
 *   saved.
 * - The function may only wait on `ctx`. One that is waiting while everything
 *   it asked for is saved is waiting on something a replay can't see.
 *
 * A step, sleep or wait with no name, a name used twice, or settings that make
 * no sense is the function's own mistake, and fails the run with
 * `workflow_error`.
 */
export async function advance<Input>(request: ReplayRequest<Input>): Promise<Decision> {
  const { asked, usedTwice, otherKind, unnamed, outcome } = await replay({ request });
  const { steps } = request;

  if (unnamed) {
    return {
      kind: "failed",
      reason: "workflow_error",
      error: "A step, sleep or wait needs a name",
    };
  }
  if (usedTwice.length > 0) {
    return {
      kind: "failed",
      reason: "workflow_error",
      error: `A name was used more than once: ${usedTwice.join(", ")}`,
    };
  }

  const invalid = [...asked.values()].flatMap(problemsWith);
  if (invalid.length > 0) {
    return { kind: "failed", reason: "workflow_error", error: invalid.join("; ") };
  }

  if (otherKind.length > 0) {
    return {
      kind: "failed",
      reason: "nondeterministic",
      error: `The workflow asked for something under a name it used for another kind of thing before: ${otherKind.join(", ")}`,
    };
  }

  const notAskedAgain = Object.keys(steps).filter((name) => !asked.has(name));
  if (notAskedAgain.length > 0) {
    return {
      kind: "failed",
      reason: "nondeterministic",
      error: `The workflow didn't ask again for what it asked for before: ${notAskedAgain.join(", ")}`,
    };
  }

  if (outcome?.ok) return { kind: "completed", output: outcome.output };

  if (outcome) {
    const { error } = outcome;
    // A step's failure that the function let through fails the run for the step's reason.
    if (error instanceof StepFailedError) {
      return { kind: "failed", reason: error.reason, error: error.message, step: error.step };
    }
    return {
      kind: "failed",
      reason: error instanceof NonRetryableError ? "non_retryable" : "workflow_error",
      error: errorMessage(error),
    };
  }

  const unfinished = [...asked.keys()].filter(
    (name) =>
      !Object.hasOwn(steps, name) ||
      steps[name].status === "open" ||
      steps[name].status === "sleeping" ||
      steps[name].status === "waiting",
  );
  if (unfinished.length === 0) {
    return {
      kind: "failed",
      reason: "nondeterministic",
      error: "The workflow is waiting on something that isn't a step, a sleep or a signal",
    };
  }
  return {
    kind: "parked",
    requested: unfinished
      .filter((name) => !Object.hasOwn(steps, name))
      .map((name) => asked.get(name)!),
    waitingOn: unfinished,
  };
}

/**
 * Finds the code of one step, by running the workflow function against what
 * is saved until it asks for that step. Returns undefined if it never does,
 * which means this code has no such step on the path the run has taken.
 * Nothing is run and nothing is checked: that is `advance`'s job.
 */
export async function locate<Input>({
  request,
  step,
}: {
  request: ReplayRequest<Input>;
  /** The name of the step to find. */
  step: string;
}): Promise<StepFunction | undefined> {
  let found: StepFunction | undefined;
  await replay({
    request,
    onAsk: ({ name, fn }) => {
      if (name === step) found ??= fn;
    },
  });
  return found;
}
