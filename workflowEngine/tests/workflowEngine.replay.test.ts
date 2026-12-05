// Replaying a workflow function is plain code over plain data, so these need no
// database or workers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  advance,
  locate,
  NonRetryableError,
  StepFailedError,
  type ReplayRequest,
  type SavedStep,
  type StepRunContext,
  type WorkflowFunction,
} from "../src/index.ts";

/** A replay request for a function, with nothing saved unless given. */
function requestFor<Input>(
  run: WorkflowFunction<Input>,
  steps: Record<string, SavedStep> = {},
  input?: Input,
): ReplayRequest<Input> {
  return { run, runId: "run-1", input: input as Input, steps };
}

const succeeded = (output: unknown): SavedStep => ({ status: "succeeded", output });
const open: SavedStep = { status: "open" };
const failed = (error = "boom"): SavedStep => ({
  status: "failed",
  reason: "attempts_exhausted",
  error,
});

/** A step function that must never be called: replaying runs no step. */
const mustNotRun = () => {
  throw new Error("a step ran during a replay");
};

test("a function that asks for nothing completes with what it returns", async () => {
  assert.deepEqual(await advance(requestFor(async () => "done")), {
    kind: "completed",
    output: "done",
  });
  // Not async at all.
  assert.deepEqual(await advance(requestFor(() => 42)), { kind: "completed", output: 42 });
});

test("a function parks on the first step it has no result for", async () => {
  const decision = await advance(
    requestFor(async (ctx) => {
      await ctx.step("first", mustNotRun);
      await ctx.step("second", mustNotRun);
    }),
  );

  assert.deepEqual(decision, {
    kind: "parked",
    requested: [{ kind: "step", name: "first", options: {} }],
    waitingOn: ["first"],
  });
});

test("saved steps hand back their outputs without running, and the function goes on", async () => {
  const run: WorkflowFunction = async (ctx) => {
    const first = await ctx.step<number>("first", mustNotRun);
    const second = await ctx.step<number>("second", mustNotRun);
    return ctx.step("third", () => first + second);
  };

  assert.deepEqual(await advance(requestFor(run, { first: succeeded(1) })), {
    kind: "parked",
    requested: [{ kind: "step", name: "second", options: {} }],
    waitingOn: ["second"],
  });
  assert.deepEqual(await advance(requestFor(run, { first: succeeded(1), second: succeeded(2) })), {
    kind: "parked",
    requested: [{ kind: "step", name: "third", options: {} }],
    waitingOn: ["third"],
  });
  assert.deepEqual(
    await advance(
      requestFor(run, { first: succeeded(1), second: succeeded(2), third: succeeded(3) }),
    ),
    { kind: "completed", output: 3 },
  );
});

test("a step that is already open is waited on, not requested again", async () => {
  const decision = await advance(
    requestFor(async (ctx) => ctx.step("only", mustNotRun), { only: open }),
  );

  assert.deepEqual(decision, { kind: "parked", requested: [], waitingOn: ["only"] });
});

test("steps asked for together are requested together, and the function goes on only when all are saved", async () => {
  const run: WorkflowFunction = async (ctx) => {
    const [left, right] = await Promise.all([
      ctx.step<string>("left", mustNotRun),
      ctx.step<string>("right", mustNotRun),
    ]);
    return ctx.step("join", () => left + right);
  };

  assert.deepEqual(await advance(requestFor(run)), {
    kind: "parked",
    requested: [
      { kind: "step", name: "left", options: {} },
      { kind: "step", name: "right", options: {} },
    ],
    waitingOn: ["left", "right"],
  });
  // One of the two has finished: nothing new to do.
  assert.deepEqual(await advance(requestFor(run, { left: succeeded("l"), right: open })), {
    kind: "parked",
    requested: [],
    waitingOn: ["right"],
  });
  assert.deepEqual(
    await advance(requestFor(run, { left: succeeded("l"), right: succeeded("r") })),
    {
      kind: "parked",
      requested: [{ kind: "step", name: "join", options: {} }],
      waitingOn: ["join"],
    },
  );
});

test("a step that failed for good throws where it was asked for, and uncaught it fails the run for the step's reason", async () => {
  const decision = await advance(
    requestFor(
      async (ctx) => {
        await ctx.step("charge", mustNotRun);
        await ctx.step("ship", mustNotRun);
      },
      { charge: { status: "failed", reason: "lost_worker", error: "Lost its worker" } },
    ),
  );

  assert.deepEqual(decision, {
    kind: "failed",
    reason: "lost_worker",
    error: "Lost its worker",
    step: "charge",
  });
});

test("a function can catch a step's failure and carry on", async () => {
  let caught: unknown;
  const run: WorkflowFunction = async (ctx) => {
    try {
      await ctx.step("charge", mustNotRun);
    } catch (err) {
      caught = err;
      await ctx.step("refund", mustNotRun);
      return "refunded";
    }
    return "charged";
  };

  assert.deepEqual(await advance(requestFor(run, { charge: failed("card declined") })), {
    kind: "parked",
    requested: [{ kind: "step", name: "refund", options: {} }],
    waitingOn: ["refund"],
  });
  assert.ok(caught instanceof StepFailedError);
  assert.equal(caught.step, "charge");
  assert.equal(caught.reason, "attempts_exhausted");
  assert.equal(caught.message, "card declined");

  assert.deepEqual(await advance(requestFor(run, { charge: failed(), refund: succeeded(null) })), {
    kind: "completed",
    output: "refunded",
  });
});

test("a function's own error fails the run: non_retryable for a NonRetryableError, workflow_error for anything else", async () => {
  assert.deepEqual(
    await advance(
      requestFor(async () => {
        throw new NonRetryableError("Rejected by the reviewer");
      }),
    ),
    { kind: "failed", reason: "non_retryable", error: "Rejected by the reviewer" },
  );
  assert.deepEqual(
    await advance(
      requestFor(async () => {
        throw new TypeError("x is not a function");
      }),
    ),
    { kind: "failed", reason: "workflow_error", error: "x is not a function" },
  );
  // Thrown before any await, by a function that isn't async.
  assert.deepEqual(
    await advance(
      requestFor(() => {
        throw "not even an Error"; // oxlint-disable-line no-throw-literal
      }),
    ),
    { kind: "failed", reason: "workflow_error", error: "not even an Error" },
  );
});

test("a failed step that is asked for but not waited on is not an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const decision = await advance(
      requestFor(
        async (ctx) => {
          void ctx.step("ignored", mustNotRun);
          await ctx.step("awaited", mustNotRun);
        },
        { ignored: failed() },
      ),
    );
    await nextTurn();

    assert.equal(decision.kind, "parked");
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("a step name used twice fails the run, even if the function catches everything", async () => {
  const decision = await advance(
    requestFor(async (ctx) => {
      try {
        await Promise.all([ctx.step("same", mustNotRun), ctx.step("same", mustNotRun)]);
      } catch {
        // Swallowing must not hide the mistake.
      }
    }),
  );

  assert.deepEqual(decision, {
    kind: "failed",
    reason: "workflow_error",
    error: "A name was used more than once: same",
  });
});

test("a step without a name fails the run", async () => {
  for (const name of ["", "  ", undefined as unknown as string]) {
    assert.deepEqual(await advance(requestFor(async (ctx) => ctx.step(name, mustNotRun))), {
      kind: "failed",
      reason: "workflow_error",
      error: "A step, sleep or wait needs a name",
    });
  }
});

test("a step is requested with the settings the function gave it", async () => {
  const decision = await advance(
    requestFor(async (ctx) =>
      Promise.all([
        ctx.step("plain", mustNotRun),
        ctx.step("leased", mustNotRun, { leaseMs: 500 }),
      ]),
    ),
  );

  assert.deepEqual(decision, {
    kind: "parked",
    requested: [
      { kind: "step", name: "plain", options: {} },
      { kind: "step", name: "leased", options: { leaseMs: 500 } },
    ],
    waitingOn: ["plain", "leased"],
  });
});

test("a step with settings that make no sense fails the run", async () => {
  const decision = await advance(
    requestFor(async (ctx) => {
      await Promise.all([
        ctx.step("a", mustNotRun, { maxAttempts: 0 }),
        ctx.step("b", mustNotRun, { backoffMs: -1, leaseMs: 1.5 }),
        ctx.step("c", mustNotRun, { backoffMs: 0, leaseMs: 1, maxAttempts: 1, timeoutMs: 1 }),
        ctx.step("d", mustNotRun, { timeoutMs: 0 }),
      ]);
    }),
  );

  assert.deepEqual(decision, {
    kind: "failed",
    reason: "workflow_error",
    error:
      "Step a needs a whole, positive maxAttempts; Step b needs a whole, positive leaseMs; Step b needs a whole backoffMs of 0 or more; Step d needs a whole, positive timeoutMs",
  });
});

test("a function that doesn't ask again for a saved step fails the run as nondeterministic", async () => {
  // The run saved "old-name"; the code now calls the step something else.
  const decision = await advance(
    requestFor(async (ctx) => ctx.step("new-name", mustNotRun), { "old-name": succeeded(1) }),
  );

  assert.deepEqual(decision, {
    kind: "failed",
    reason: "nondeterministic",
    error: "The workflow didn't ask again for what it asked for before: old-name",
  });
});

test("a function whose path depends on which step finished first is caught", async () => {
  const run: WorkflowFunction = async (ctx) => {
    const winner = await Promise.race([
      ctx.step<string>("fast", mustNotRun),
      ctx.step<string>("slow", mustNotRun),
    ]);
    return ctx.step(`after-${winner}`, mustNotRun);
  };

  // "slow" happened to finish first, so the run went on to after-slow.
  const first = await advance(requestFor(run, { fast: open, slow: succeeded("slow") }));
  assert.deepEqual(first, {
    kind: "parked",
    requested: [{ kind: "step", name: "after-slow", options: {} }],
    waitingOn: ["fast", "after-slow"],
  });

  // With both saved, the race picks "fast": a different path from the one taken.
  const second = await advance(
    requestFor(run, { fast: succeeded("fast"), slow: succeeded("slow"), "after-slow": open }),
  );
  assert.deepEqual(second, {
    kind: "failed",
    reason: "nondeterministic",
    error: "The workflow didn't ask again for what it asked for before: after-slow",
  });
});

test("a function waiting on something that isn't a step fails the run as nondeterministic", async () => {
  const decision = await advance(
    requestFor(
      async (ctx) => {
        await ctx.step("first", mustNotRun);
        await new Promise(() => {}); // stands for a timer or a request
      },
      { first: succeeded(1) },
    ),
  );

  assert.deepEqual(decision, {
    kind: "failed",
    reason: "nondeterministic",
    error: "The workflow is waiting on something that isn't a step, a sleep or a signal",
  });
});

test("a step may be named like something every object has", async () => {
  const run: WorkflowFunction = async (ctx) => ctx.step("toString", mustNotRun);

  assert.deepEqual(await advance(requestFor(run)), {
    kind: "parked",
    requested: [{ kind: "step", name: "toString", options: {} }],
    waitingOn: ["toString"],
  });
  assert.deepEqual(await advance(requestFor(run, { toString: succeeded("ok") })), {
    kind: "completed",
    output: "ok",
  });
});

test("locate finds a step's code behind saved steps, with the values those steps produced", async () => {
  const run: WorkflowFunction<{ factor: number }> = async (ctx) => {
    const base = await ctx.step<number>("base", mustNotRun);
    return ctx.step("scaled", () => base * ctx.input.factor);
  };
  const request = requestFor(run, { base: succeeded(21), scaled: open }, { factor: 2 });

  const fn = await locate({ request, step: "scaled" });

  assert.equal(await fn?.({} as StepRunContext), 42);
});

test("locate finds one of several steps asked for together", async () => {
  const run: WorkflowFunction = async (ctx) =>
    Promise.all([ctx.step("left", () => "l"), ctx.step("right", () => "r")]);
  const request = requestFor(run, { left: open, right: open });

  assert.equal(await (await locate({ request, step: "right" }))?.({} as StepRunContext), "r");
});

test("locate returns undefined for a step the function never reaches", async () => {
  const run: WorkflowFunction = async (ctx) => {
    await ctx.step("first", mustNotRun);
    await ctx.step("second", mustNotRun);
  };

  // Not reached yet: "first" has no result, so the function is still waiting there.
  assert.equal(
    await locate({ request: requestFor(run, { first: open }), step: "second" }),
    undefined,
  );
  // Not in this code at all.
  assert.equal(
    await locate({ request: requestFor(run, { first: succeeded(1) }), step: "third" }),
    undefined,
  );
});

test("a run with a thousand saved steps replays to the end", async () => {
  const run: WorkflowFunction = async (ctx) => {
    let total = 0;
    for (let i = 0; i < 1000; i++) total += await ctx.step<number>(`step-${i}`, mustNotRun);
    return total;
  };
  const steps = Object.fromEntries(
    Array.from({ length: 1000 }, (_, i) => [`step-${i}`, succeeded(1)]),
  );

  assert.deepEqual(await advance(requestFor(run, steps)), { kind: "completed", output: 1000 });
});

const sleeping: SavedStep = { status: "sleeping" };
const slept: SavedStep = { status: "slept" };

test("a function parks on a sleep until it is saved as over", async () => {
  const run: WorkflowFunction = async (ctx) => {
    await ctx.sleep("pause", 5000);
    return "awake";
  };

  assert.deepEqual(await advance(requestFor(run)), {
    kind: "parked",
    requested: [{ kind: "sleep", name: "pause", ms: 5000 }],
    waitingOn: ["pause"],
  });
  assert.deepEqual(await advance(requestFor(run, { pause: sleeping })), {
    kind: "parked",
    requested: [],
    waitingOn: ["pause"],
  });
  assert.deepEqual(await advance(requestFor(run, { pause: slept })), {
    kind: "completed",
    output: "awake",
  });
});

test("a sleep and a step asked for together are requested together, in the order asked", async () => {
  const run: WorkflowFunction = async (ctx) => {
    await Promise.all([ctx.sleep("pause", 100), ctx.step("work", mustNotRun)]);
    return "both";
  };

  assert.deepEqual(await advance(requestFor(run)), {
    kind: "parked",
    requested: [
      { kind: "sleep", name: "pause", ms: 100 },
      { kind: "step", name: "work", options: {} },
    ],
    waitingOn: ["pause", "work"],
  });
  // Either one finishing alone isn't enough.
  assert.deepEqual(await advance(requestFor(run, { pause: slept, work: open })), {
    kind: "parked",
    requested: [],
    waitingOn: ["work"],
  });
  assert.deepEqual(await advance(requestFor(run, { pause: sleeping, work: succeeded(1) })), {
    kind: "parked",
    requested: [],
    waitingOn: ["pause"],
  });
  assert.deepEqual(await advance(requestFor(run, { pause: slept, work: succeeded(1) })), {
    kind: "completed",
    output: "both",
  });
});

test("a sleep needs a whole number of milliseconds, 0 or more", async () => {
  for (const ms of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "100" as unknown as number]) {
    assert.deepEqual(
      await advance(requestFor((ctx) => ctx.sleep("pause", ms))),
      {
        kind: "failed",
        reason: "workflow_error",
        error: "Sleep pause needs a whole ms of 0 or more",
      },
      `ms ${ms}`,
    );
  }
  const zero = await advance(requestFor((ctx) => ctx.sleep("pause", 0)));
  assert.equal(zero.kind, "parked");
});

test("a sleep needs a name of its own", async () => {
  assert.deepEqual(await advance(requestFor((ctx) => ctx.sleep("", 100))), {
    kind: "failed",
    reason: "workflow_error",
    error: "A step, sleep or wait needs a name",
  });
  assert.deepEqual(
    await advance(
      requestFor(async (ctx) => {
        await Promise.all([ctx.step("same", mustNotRun), ctx.sleep("same", 100)]);
      }),
    ),
    { kind: "failed", reason: "workflow_error", error: "A name was used more than once: same" },
  );
});

test("a function that doesn't ask again for a sleep it asked for fails the run as nondeterministic", async () => {
  const decision = await advance(
    requestFor(async (ctx) => ctx.step("work", mustNotRun), { pause: slept, work: open }),
  );
  assert.deepEqual(decision, {
    kind: "failed",
    reason: "nondeterministic",
    error: "The workflow didn't ask again for what it asked for before: pause",
  });
});

test("a step asked for where a sleep is saved, or the other way round, fails the run as nondeterministic", async () => {
  const error =
    "The workflow asked for something under a name it used for another kind of thing before: it";
  for (const saved of [sleeping, slept]) {
    assert.deepEqual(
      await advance(requestFor((ctx) => ctx.step("it", mustNotRun), { it: saved })),
      { kind: "failed", reason: "nondeterministic", error },
    );
  }
  for (const saved of [open, succeeded(1), failed()]) {
    assert.deepEqual(await advance(requestFor((ctx) => ctx.sleep("it", 100), { it: saved })), {
      kind: "failed",
      reason: "nondeterministic",
      error,
    });
  }
});

test("locate finds a step's code behind a sleep that is over, and not behind one that isn't", async () => {
  const run: WorkflowFunction = async (ctx) => {
    await ctx.sleep("pause", 100);
    return ctx.step("after", () => "ran");
  };

  const fn = await locate({
    request: requestFor(run, { pause: slept, after: open }),
    step: "after",
  });
  assert.equal(await fn?.({} as StepRunContext), "ran");
  assert.equal(
    await locate({ request: requestFor(run, { pause: sleeping }), step: "after" }),
    undefined,
  );
});

const waiting: SavedStep = { status: "waiting" };
const received = (payload: unknown): SavedStep => ({ status: "received", payload });
const timedOut: SavedStep = { status: "timed_out" };
const limit = { timeoutMs: 5000 };

test("a function parks on a wait until its signal is saved, and is handed the payload", async () => {
  const run: WorkflowFunction = async (ctx) => {
    const approval = await ctx.waitForSignal<{ by: string }>("approved", { timeoutMs: 5000 });
    return approval?.payload.by;
  };

  assert.deepEqual(await advance(requestFor(run)), {
    kind: "parked",
    requested: [{ kind: "wait", name: "approved", timeoutMs: 5000 }],
    waitingOn: ["approved"],
  });
  assert.deepEqual(await advance(requestFor(run, { approved: waiting })), {
    kind: "parked",
    requested: [],
    waitingOn: ["approved"],
  });
  assert.deepEqual(await advance(requestFor(run, { approved: received({ by: "ada" }) })), {
    kind: "completed",
    output: "ada",
  });
});

test("a wait that timed out hands back null, and one that got a null payload doesn't", async () => {
  const run: WorkflowFunction = async (ctx) => {
    const signal = await ctx.waitForSignal("approved", { timeoutMs: 5000 });
    return signal === null ? "timed out" : { got: signal.payload };
  };

  assert.deepEqual(await advance(requestFor(run)), {
    kind: "parked",
    requested: [{ kind: "wait", name: "approved", timeoutMs: 5000 }],
    waitingOn: ["approved"],
  });
  assert.deepEqual(await advance(requestFor(run, { approved: timedOut })), {
    kind: "completed",
    output: "timed out",
  });
  assert.deepEqual(await advance(requestFor(run, { approved: received(null) })), {
    kind: "completed",
    output: { got: null },
  });
});

test("a wait needs a whole, positive timeoutMs", async () => {
  for (const timeoutMs of [
    undefined as unknown as number,
    0,
    -1,
    1.5,
    Number.NaN,
    "100" as unknown as number,
  ]) {
    assert.deepEqual(
      await advance(requestFor((ctx) => ctx.waitForSignal("approved", { timeoutMs }))),
      {
        kind: "failed",
        reason: "workflow_error",
        error: "Wait approved needs a whole, positive timeoutMs",
      },
      `timeoutMs ${timeoutMs}`,
    );
  }
});

test("a wait asked for with no options at all fails the run, it doesn't throw", async () => {
  const untyped = (ctx: { waitForSignal(name: string): Promise<unknown> }) =>
    ctx.waitForSignal("approved");

  assert.deepEqual(await advance(requestFor(untyped as unknown as WorkflowFunction)), {
    kind: "failed",
    reason: "workflow_error",
    error: "Wait approved needs a whole, positive timeoutMs",
  });
});

test("a wait needs a name of its own", async () => {
  assert.deepEqual(await advance(requestFor((ctx) => ctx.waitForSignal("", limit))), {
    kind: "failed",
    reason: "workflow_error",
    error: "A step, sleep or wait needs a name",
  });
  assert.deepEqual(
    await advance(
      requestFor(async (ctx) => {
        await Promise.all([ctx.waitForSignal("same", limit), ctx.waitForSignal("same", limit)]);
      }),
    ),
    { kind: "failed", reason: "workflow_error", error: "A name was used more than once: same" },
  );
});

test("a wait asked for where a step or sleep is saved, or the other way round, fails the run as nondeterministic", async () => {
  const error =
    "The workflow asked for something under a name it used for another kind of thing before: it";
  const expected = { kind: "failed", reason: "nondeterministic", error };
  for (const saved of [open, succeeded(1), failed(), sleeping, slept]) {
    assert.deepEqual(
      await advance(requestFor((ctx) => ctx.waitForSignal("it", limit), { it: saved })),
      expected,
    );
  }
  for (const saved of [waiting, received(1), timedOut]) {
    assert.deepEqual(
      await advance(requestFor((ctx) => ctx.step("it", mustNotRun), { it: saved })),
      expected,
    );
    assert.deepEqual(
      await advance(requestFor((ctx) => ctx.sleep("it", 100), { it: saved })),
      expected,
    );
  }
});

test("a function that takes a different path once a wait is over fails the run as nondeterministic", async () => {
  // Racing a wait against a sleep: whichever is saved as over first decides
  // the path, and the other being over later changes it.
  const run: WorkflowFunction = async (ctx) => {
    const winner = await Promise.race([
      ctx.waitForSignal("approved", limit).then(() => "approved"),
      ctx.sleep("deadline", 100).then(() => "late"),
    ]);
    if (winner === "late") await ctx.step("escalate", mustNotRun);
    return winner;
  };

  assert.deepEqual(await advance(requestFor(run, { approved: waiting, deadline: slept })), {
    kind: "parked",
    requested: [{ kind: "step", name: "escalate", options: {} }],
    waitingOn: ["approved", "escalate"],
  });
  assert.deepEqual(
    await advance(requestFor(run, { approved: received(1), deadline: slept, escalate: open })),
    {
      kind: "failed",
      reason: "nondeterministic",
      error: "The workflow didn't ask again for what it asked for before: escalate",
    },
  );
});
