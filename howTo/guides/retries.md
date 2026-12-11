# Retries

A step that throws is tried again, by itself. This page covers how many times, how long between tries, and what happens when the tries run out.

## How a retry works

1. A step throws an error.
2. The engine saves the error and makes the step wait. The first wait is `backoffMs`, and each one after is twice as long, up to `maxBackoffMs`.
3. When the wait is over, any worker can take the step. It runs again as the next `attempt`.
4. This repeats until the step succeeds or has used its `maxAttempts`.

Only the step that threw runs again. Steps that finished before it keep their results.

With the defaults, a step gets 3 attempts, waiting about 1 second and then about 2 seconds between them.

## Set them for one step

<<< @/samples/retries.ts#options

| Option        | What it is                                               | Default |
| ------------- | -------------------------------------------------------- | ------- |
| `maxAttempts` | How many times the step may run, counting the first      | 3       |
| `backoffMs`   | The wait before the first retry. It doubles for each one | 1000    |

## Set them for every step

The engine's settings are what a step gets when it sets nothing itself:

```ts
createWorkflowEngine({
  // ...
  settings: {
    timeoutMs: 60_000,
    maxAttempts: 5,
    backoffMs: 500,
    maxBackoffMs: 60_000, // no retry ever waits longer than this
  },
});
```

`maxBackoffMs` is an engine setting only. A step can't set its own.

## Fail without retrying

Some failures are decisions, not glitches: a declined card, an item out of stock. Trying again won't change the answer. Throw a `NonRetryableError` and the step fails at once, whatever attempts it has left.

<<< @/samples/retries.ts#nonRetryable

## When a step fails for good

A step that has no attempts left, or threw a `NonRetryableError`, has failed for good. The engine then throws a `StepFailedError` inside your workflow, at the line that asked for the step.

- **If you don't catch it,** the run fails, for the step's reason.
- **If you catch it,** the run carries on. This is how you undo earlier steps.

<<< @/samples/retries.ts#catch

A `StepFailedError` has the step's name as `step`, the step's own error as `message`, and a `reason`:

| Reason               | What happened                                                            |
| -------------------- | ------------------------------------------------------------------------ |
| `attempts_exhausted` | It kept throwing, or running out of time, until it ran out of attempts   |
| `non_retryable`      | It threw a `NonRetryableError`                                           |
| `lost_worker`        | Its worker stopped answering on every attempt it had                     |
| `unknown_step`       | A worker went to run the step and the workflow's code never asked for it |

## What counts as an attempt

- A step that **throws** uses an attempt.
- A step that **runs past its time limit** uses an attempt. See [Leases and time limits](./leases).
- A step whose **worker stopped answering** uses an attempt, and runs again without a wait.

## Run a failed run again

A run that failed can be resumed once the cause is fixed. Steps that succeeded keep their results, and the failed step gets a fresh set of attempts. See [Cancel and resume](./cancel#resume-a-run).

## Watch out for

- **A retried step runs its code again from the start.** Make it safe to repeat with `step.idempotencyKey`. See [Workflows and steps](./workflows#a-step-can-run-more-than-once).
- **An error thrown by the workflow's own code, outside a step, is not retried.** It fails the run with the reason `workflow_error`.
- **A retry never starts before its wait is over,** but it can start a little after: workers hear about it up to `relayIntervalMs` later.
