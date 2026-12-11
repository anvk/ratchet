# Workflows and steps

How to write a workflow, and the four rules its code must keep.

## Define a workflow

<<< @/samples/firstWorkflow/welcome.ts

`defineWorkflow` takes:

| Field         | What it is                                                                          |
| ------------- | ----------------------------------------------------------------------------------- |
| `name`        | How you refer to the workflow when you start a run. Unique within an engine         |
| `version`     | Any text you choose, such as `"1"`. See [Changing a workflow](#changing-a-workflow) |
| `run`         | The function. It gets `ctx`, and what it returns is the run's output                |
| `concurrency` | Optional. Keeps runs from overlapping. See [Concurrency groups](./concurrency)      |

## What `ctx` gives you

| Call                                     | What it does                                                 |
| ---------------------------------------- | ------------------------------------------------------------ |
| `ctx.input`                              | The input the run was started with                           |
| `ctx.runId`                              | The run's id                                                 |
| `ctx.step(name, fn, options?)`           | Runs a piece of work and returns its result. See below       |
| `ctx.sleep(name, ms)`                    | Waits for an amount of time. See [Sleeps](./sleeps)          |
| `ctx.waitForSignal(name, { timeoutMs })` | Waits for a signal sent to the run. See [Signals](./signals) |

## Steps

`ctx.step(name, fn, options)` asks for a step and waits for its result.

`fn` does the work. It receives one argument with:

| Field            | What it is                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| `attempt`        | Starts at 1, and goes up each time the step runs again                                                    |
| `idempotencyKey` | The same text on every attempt of this step: `runId:stepName`. Pass it to anything that has a side effect |
| `abortSignal`    | Fires when the result won't be used: the attempt ran out of time, or the run was cancelled                |
| `runId`          | The run's id                                                                                              |
| `stepName`       | The step's name                                                                                           |

`options` are the step's own `maxAttempts`, `backoffMs`, `leaseMs` and `timeoutMs`. Each falls back to the engine's setting. See [Retries](./retries) and [Leases and time limits](./leases).

### A step can run more than once

A step that throws is tried again. So is a step whose worker died after doing the work but before saving the result. The engine promises a step that succeeded is never run again; it can't promise the step ran only once.

So every step must be safe to repeat. Pass `step.idempotencyKey` to the service you call, so it can recognise the second request:

```ts
await ctx.step("charge-card", (step) =>
  chargeCard({ orderId, amountCents, key: step.idempotencyKey }),
);
```

### Steps side by side

Steps asked for together, without waiting in between, are all ready at once, and different workers can take them at the same time:

```ts
const [risk, sanctions] = await Promise.all([
  ctx.step("score-risk", () => scoreRisk(payment)),
  ctx.step("screen-sanctions", () => screenSanctions(payment)),
]);
```

### What a step returns

A step's result is saved as JSON, and the workflow gets back what was saved. So `undefined` comes back as `null`, and a `Date` comes back as text. Return plain data.

## The four rules

The engine runs your function again from the top each time one of its steps finishes, handing back the results it has saved. For that to work, the function must do the same thing every time it is given the same results.

1. **Only `await` what `ctx` gives you.** No timers and no requests outside a step.
2. **Put anything that can differ between two runs inside a step.** The clock, random numbers, anything read from outside.
3. **Use each name once in a run.** Steps, sleeps and waits share one set of names. In a loop, put the counter in the name.
4. **Change `version` when runs in progress couldn't carry on with the new code.** See below.

```ts
// Wrong: a different value every time the function is run again.
const startedAt = Date.now();

// Right: read once, saved, and the same from then on.
const startedAt = await ctx.step("read-clock", () => Date.now());
```

Where the engine can tell a rule was broken, the run fails with the reason `nondeterministic` or `workflow_error`. It can't always tell, so these are rules to keep, not errors to rely on.

## Reuse a piece of a workflow

A workflow is a function, so a shared piece is a function that takes `ctx`:

```ts
async function notify(ctx: WorkflowContext, who: string) {
  await ctx.step(`email-${who}`, () => sendEmail({ to: who, subject: "Done" }));
}
```

Keep its step names from clashing with the caller's, since a name is used once in a run.

## Keep workflows in their own files

Put each workflow in a file that doesn't import your engine. The engine's file imports the workflows, so a workflow file that imports the engine back makes a circle, and depending on which file loads first the process can fail to start with `Cannot access … before initialization`.

```
welcome.ts   defines the workflow          imports nothing of yours
engine.ts    creates the engine            imports welcome.ts
api.ts       starts runs, sends signals    imports engine.ts
```

## Changing a workflow

A run belongs to the version it started on, and only workers with that version work on it.

- **A change that runs in progress can pick up** needs no new version: a bug fixed inside a step, a new step added at the end.
- **A change they couldn't carry on with** needs one: a step renamed, removed, or added before a step that some run has already finished.

The engine can't see inside your function, so `version` is the only thing that tells it the code changed. See [Change a workflow that has runs in progress](../change-a-workflow) for which changes are safe and how to roll out a new version.

## Watch out for

- **`Promise.race` isn't supported.** Which side wins isn't saved, so a replay can pick the other. Use a step's own `timeoutMs`, or a wait's.
- **A workflow can't start another workflow and wait for it.** A step can call `engine.startRun` to start one, with an idempotency key, and carry on without waiting.
- **Every step runs the function again.** That is quick, a few milliseconds with a thousand saved steps, but a run isn't meant to have hundreds of thousands of steps.
