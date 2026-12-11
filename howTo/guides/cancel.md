# Cancel and resume

How to stop a run that is in progress, and how to start a failed or cancelled run again from where it stopped.

## Cancel a run

<<< @/samples/cancel.ts#cancel

`engine.cancelRun(runId)` returns `true` if it cancelled the run, and `false`, changing nothing, if the run had already finished or doesn't exist.

### What the engine does

1. The run becomes `cancelled` at once. Its workflow's code is never run again.
2. Steps that hadn't started become `skipped`. Sleeps and waits that weren't over are skipped too.
3. A step that a worker is running right now becomes `failed`, with the reason `cancelled`. The worker is told, its `abortSignal` fires, and whatever it returns is refused.
4. If the run held a slot in a [concurrency group](./concurrency), the slot goes to the oldest waiting run.

`cancelled` is a status of its own. A cancelled run is not a failed run.

### Stop the work in progress

The engine can't force a step's code to stop. It tells it, through `step.abortSignal`. Pass the signal on, and a cancelled step really stops:

<<< @/samples/download.ts#abort

A step that ignores the signal runs to its end. Its result is thrown away, but whatever it did to the outside world has happened.

## Resume a run

A run that failed or was cancelled can be started again from where it stopped. The engine calls this a **redrive**.

<<< @/samples/cancel.ts#redrive

`engine.redriveRun(runId)` returns `true` if the run was resumed, and `false`, changing nothing, if it can't be.

### What the engine does

1. Everything that finished well is kept: steps that succeeded keep their results, sleeps that were over stay over, and waits that got their signal keep its payload.
2. Everything else is removed, and asked for again when the workflow's code gets back to it. A failed step gets a fresh set of attempts.
3. The run is `queued` again, and a worker picks it up.

The run's history isn't lost: the events from before the redrive stay.

### Which runs can be resumed

- **A cancelled run:** always.
- **A failed run:** when fixing something could change the outcome. A service that was down, a worker that kept crashing, a bug in the workflow's code.
- **Not** a run that failed with `non_retryable`. That was a decision, such as a declined payment, and asking again won't change it.
- **Not** a run that succeeded.

To decide whether to show a button, without calling the engine:

<<< @/samples/cancel.ts#buttons

## Fix a bug, then resume

A run that failed because of a mistake in the workflow's code, with the reason `workflow_error` or `nondeterministic`, can be resumed after you deploy the fix. Leave `version` as it was, so that workers with the fixed code pick the run up.

## Watch out for

- **A cancelled run can't clean up after itself.** Its code isn't run again, so nothing undoes the steps that had finished. If a cancel needs to undo things, don't cancel: send the run a [signal](./signals) and let the workflow undo them itself.
- **A running step hears of a cancel up to `relayIntervalMs` later,** 100ms by default. Without an orchestrator running, it hears at its next heartbeat, up to a third of its lease later.
- **A resumed run goes to the back of the line** in its concurrency group.
- **A wait that timed out is asked again as a new wait** after a redrive, with its full time limit.
