# Start and read runs

How to start a run, make sure it starts only once, and find out what happened to it.

## Start a run

<<< @/samples/runs.ts#start

`engine.startRun` takes:

| Field            | What it is                                                        |
| ---------------- | ----------------------------------------------------------------- |
| `workflow`       | The workflow's name                                               |
| `input`          | Optional. What the run starts with, as `ctx.input`. Saved as JSON |
| `idempotencyKey` | Optional. Makes a repeated request start nothing                  |

It returns the run's id as soon as the run is saved. It doesn't wait for the run, and it doesn't run your code: workers do that. So it is quick, and safe to call from a request handler.

A name the engine doesn't have throws an `UnknownWorkflowError`, and nothing is created:

<<< @/samples/runs.ts#unknown

## Start a run only once

Requests get repeated: a user clicks twice, a client retries after a lost reply. Give `startRun` an `idempotencyKey` and every request with the same key gets the same run. The first one creates it, and the rest return its id.

Build the key from what the run is about, such as an order's id, not from anything random.

## Read a run

<<< @/samples/runs.ts#read

`engine.getRun(runId)` returns `null` if there is no such run, or:

| Field           | What it is                                                            |
| --------------- | --------------------------------------------------------------------- |
| `id`            | The run's id                                                          |
| `workflow`      | The workflow's name                                                   |
| `version`       | The version the run started on                                        |
| `status`        | `queued`, `running`, `succeeded`, `failed` or `cancelled`             |
| `input`         | What it was started with                                              |
| `output`        | What the workflow returned. `null` unless it succeeded                |
| `error`         | Why it failed, in words. `null` unless it failed                      |
| `failureReason` | Why it failed, as one of a fixed set. `null` unless it failed         |
| `createdAt`     | When it was started                                                   |
| `startedAt`     | When its code first ran. `null` while it is queued                    |
| `finishedAt`    | `null` until it has succeeded, failed or been cancelled               |
| `steps`         | Its steps, sleeps and waits, in the order the workflow asked for them |

Each entry of `steps` has a `name`, a `kind` (`step`, `sleep` or `wait`), a `status`, its `attempt`, its `output`, its last `error`, and when it started and finished.

A step's `status` is one of:

| Status      | Meaning                                           |
| ----------- | ------------------------------------------------- |
| `ready`     | Waiting for a worker, or waiting to be retried    |
| `running`   | A worker is on it                                 |
| `succeeded` | Done. For a wait: its signal came                 |
| `failed`    | Failed for good                                   |
| `skipped`   | Asked for, but the run finished before it started |
| `sleeping`  | A sleep whose time hasn't passed                  |
| `waiting`   | A wait whose signal hasn't come                   |
| `timed_out` | A wait whose time ran out                         |

Everything comes from one moment, so the run and its steps always agree with each other.

## Why a run failed

A failed run's `failureReason` is one of:

| Reason               | What happened                                                              | Can be resumed |
| -------------------- | -------------------------------------------------------------------------- | -------------- |
| `attempts_exhausted` | A step kept failing until it ran out of attempts                           | Yes            |
| `lost_worker`        | A step kept losing its worker until it ran out of attempts                 | Yes            |
| `non_retryable`      | A step threw a `NonRetryableError`                                         | No             |
| `workflow_error`     | The workflow's own code threw, outside a step                              | Yes            |
| `nondeterministic`   | The workflow took a different path than its saved steps say it took before | Yes            |
| `unknown_step`       | A worker went to run a step and the workflow's code never asked for it     | Yes            |

See [Cancel and resume](./cancel) for resuming.

## Wait for a run to finish

The engine has no call that waits for a run. Read it again until `finishedAt` is set, as the [Quickstart](../quickstart#_5-start-a-run) does, or have the workflow's last step tell whoever needs to know.

## Watch out for

- **A run's id is the only way to reach it** through the engine. Save it next to the thing the run is about.
- **`getRun` shows the steps asked for so far,** not the ones the workflow will ask for later. The engine doesn't know those until the code gets there.
- **A deleted run is gone.** With [retention](./retention) on, `getRun` returns `null` for it, and its idempotency key starts a new run.
