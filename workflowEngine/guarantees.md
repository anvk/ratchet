# Guarantees

What the engine promises. Each guarantee is backed by a test in
`workflowEngine/tests/`.

A workflow is code: a function that asks for steps and returns the run's
output. Workers run that code: the workflow's, to see what it asks for next,
and the steps'. The guarantees about recovering lost steps are kept by the
orchestrator, so they hold while at least one orchestrator is running.

## Workflows as code

- **A workflow is run again from the top, and a step that has finished never
  runs again.** Each time a step finishes, the run's code is run against what
  the run has saved. A step whose output is saved hands it back at once, so the
  code goes straight to the first thing it doesn't have yet.
- **A step runs when the workflow asks for it.** A run has no steps until its
  code asks. Steps asked for without waiting in between, as in `Promise.all`,
  are asked for together and are all ready at once.
- **A step that waits for several others is asked for exactly once,** even
  when they finish at the same moment on different workers. What a run does
  next is only ever decided with the run locked, from everything saved by
  then, so one of the two finishing steps is seen second, with both results.
- **A run lasts exactly as long as its workflow's code.** When the code
  returns, the run succeeds with what it returned as its output. When it
  throws, the run fails with that error. Either way the run is over at once,
  and every step it asked for that hasn't finished is stopped. One that hadn't
  started becomes `skipped`. One that was still running becomes `failed`, with
  the reason `cancelled`; it is told at its next heartbeat, and its result is
  refused.
- **A step that fails for good is thrown into the workflow, where it asked for
  the step.** As a `StepFailedError`, with the step's name, reason and message.
  The workflow may catch it and carry on, for example to undo earlier work. If
  it doesn't, the run fails with that step's reason.
- **An error in the workflow's own code fails the run, and isn't retried.**
  With `non_retryable` for a `NonRetryableError`, and `workflow_error` for
  anything else.
- **A workflow that takes a different path than before fails its run, it
  doesn't quietly do something else.** If the code doesn't ask again for a step
  the run has saved, or waits on something that isn't a step, the run fails
  with `nondeterministic`. That happens when the code changed under the run
  without a new `version`, or decides on something that isn't saved.
- **A step needs a name, used once in a run, and settings that make sense.**
  Otherwise the run fails with `workflow_error`.
- **A step is found by running the workflow up to it.** A worker that claims a
  step runs the workflow's code, with the results saved when it claimed, until
  the code asks for that step, and runs the function given there. If the code
  never asks, the step fails with `unknown_step`.
- **A step's settings come from where the workflow asks for it.** `leaseMs`,
  `maxAttempts`, `backoffMs` and `timeoutMs`, each falling back to the
  engine's.

## Steps and runs

- **One worker holds a step at a time.** Competing workers never claim the same
  step.
- **A step whose worker disappears runs again.** Each claim comes with a lease,
  which the worker renews with heartbeats while the step runs. When a lease
  expires (the worker crashed, froze or lost its connection), the orchestrator
  makes the step ready, and the next claim is a new attempt. So steps run **at
  least once**: a step whose worker died after doing its work, but before
  saving the result, does that work again.
- **A step that lost its lease can't finish it.** Its renewals fail, its
  `abortSignal` fires, and its result is refused when it comes, because the
  worker and attempt no longer match.
- **A step's lease is its own `leaseMs`, or the engine's default.** This holds
  however the step is claimed, including when a worker takes the next step of
  its run straight after finishing one.
- **A lease is swept once,** however many orchestrators are running.
- **A step that throws is retried, and only that step.** It runs again after a
  backoff (its `backoffMs`, doubling each time up to the engine's
  `maxBackoffMs`, spread by up to 20%), while it has attempts left. Steps that
  already succeeded never run again.
- **A retry doesn't start before its backoff is over.** A step waiting to retry
  can't be claimed until then.
- **A `NonRetryableError` fails the step at once,** whatever attempts it has
  left.
- **Every step has a limit on attempts.** Its own `maxAttempts`, or the
  engine's default. Errors and lost leases both use up attempts, so a step that
  crashes its worker every time stops too, with `lost_worker`.
- **Every attempt of a step has a time limit.** The step's own `timeoutMs`, or
  the engine's, which has no default: an engine can't be created without one.
  When the limit passes, the worker fires the step's `abortSignal`, stops
  waiting for it, and records a failed attempt with the error
  `Timed out after …ms`. It is retried like any other error while the step has
  attempts left.
- **What a timed-out attempt returns or throws later is discarded,** and can't
  crash its worker.
- **Every failed step and run records why.** `failure_reason` is set exactly
  when the status is `failed` (a database check enforces it): `non_retryable`,
  `attempts_exhausted`, `lost_worker`, `unknown_step`, `workflow_error`,
  `nondeterministic`, or for a step only, `cancelled`.
- **A run that hasn't finished can be cancelled.** It becomes `cancelled` at
  once, in one transaction, and its code is never run again. Its steps are
  stopped as when a run ends by itself: one that was running becomes `failed`
  with the reason `cancelled`, and the rest `skipped`.
- **A cancelled run isn't a failed run.** `cancelled` is a status of its own,
  with no failure reason.
- **A worker still running a step of a cancelled run can't save its result.**
  Its next heartbeat fails, the step's `abortSignal` fires, and what it returns
  is refused.
- **A run that has finished can't be cancelled.** Nothing changes.
- **A cancelled run can be resumed,** like a failed one.
- **A failed run can be resumed if a fix could cure it.** Redriving a run that
  failed with `attempts_exhausted`, `lost_worker`, `unknown_step`,
  `workflow_error` or `nondeterministic` makes it `queued` again, as the same
  run. Steps that succeeded keep their outputs and never run again. Every other
  step is removed, and asked for again, with fresh attempts, when the
  workflow's code gets back to it. `non_retryable` runs can't be redriven.
- **A worker still holding a step from before a redrive can't save over the
  new one.** Its step is gone, so its heartbeat fails and its result is
  refused.
- **A redrive loses no history.** What happened before it stays in the run's
  events.
- **A run is told when one of its steps is failed by the orchestrator.** The
  orchestrator never runs your code, so it marks the run, and a worker with the
  run's version runs the code, which may catch the failure.
- **One worker runs a run's code at a time.** Two workers never work out what
  the same run does next at once.
- **A worker only works on runs it has the same code for.** A run belongs to
  the workflow version it started on, and workers only claim steps, and only
  run the code, of versions they have. During a deploy, old workers finish old
  runs and new workers take new ones.
- **A workflow gets a new version when its `version` changes, and only then.**
  `version` is text every workflow must give.
- **A run records the version it started on.** Its `workflow_version` is the
  definition's `version` at that moment and never changes, whatever is
  deployed later.
- **A run is created whole or not at all,** and so is every change after it:
  a step's result, what the workflow asked for next and the events that say so
  are saved in one transaction.
- **The history matches the state.** Every state change writes its event in
  the same transaction.
- **A repeated idempotency key starts one run.** Every request with the same
  key gets the same run's id, even when they race.
- **A step's idempotency key never changes.** It is `runId:stepName` on every
  attempt, for passing to anything with side effects.
- **A worker told to stop finishes the step it is on.** It claims nothing
  more, and the engine closes when the step is saved, or after
  `closeTimeoutMs`.
- **Claim order is a preference, never a requirement.** With `sticky`, a run
  stays on the worker that started it while that worker is free; any worker
  can still carry it on.

## Concurrency groups

A workflow with `concurrency` puts each run in a group, by a key worked out
from the run's input, and limits how many runs of a group are in progress at
once.

- **A group never has more runs in progress than its limit,** however many
  start, finish or are redriven at the same moment. A run is in progress from
  when it is admitted until it finishes.
- **A waiting run does nothing.** Its code isn't run and it has no steps until
  it is admitted.
- **Waiting runs are admitted oldest first.**
- **A run that finishes hands its slot on in the same transaction,** whether it
  succeeded or failed. Slots are counted from the runs themselves, never kept
  as a number, so one can't be lost.
- **Runs of different groups never wait for each other,** and a run whose key
  is `null` is in no group.
- **A cancelled run gives up its slot at once,** to the oldest waiting run.
- **A run cancelled while it waits is never started,** even when its group's
  slot comes free at the same moment.
- **A redriven run goes back in line.** It gave up its slot when it failed, and
  waits if its group is full by then.
- **A run keeps the key and limit it started with.** Changing a workflow's
  `limit` applies to runs started afterwards, and makes no new version.
- **A key function that throws starts no run.** `startRun` throws its error.

## Limitations

- **Lost steps wait for an orchestrator.** With none running, a step whose
  worker died stays `running`.
- **A step that blocks the event loop for longer than its lease loses it,**
  because heartbeats can't run. Give heavy synchronous steps a longer `leaseMs`.
- **After a redrive, a step's row no longer shows its earlier failure.** The
  row is new, with its attempts counted from 1. The earlier attempts are only in
  the run's events.
- **A run that never finishes keeps its group's slot.** The runs waiting behind
  it wait for as long as it takes. Every step has a time limit, but a run as a
  whole has none.
- **The engine can't make a step's side effects safe to repeat.** It retries;
  each step has to recognise a repeat itself, with its idempotency key.
- **A time limit doesn't stop a step's code.** A step that ignores its
  `abortSignal` carries on in its worker after it has timed out, alongside
  whatever the worker does next.
- **A time limit is a timer in the worker.** A worker that has died, or whose
  event loop is blocked, can't run it. Then the lease is what recovers the
  step.
- **A cancelled run can't clean up after itself.** Its code isn't run again,
  so nothing undoes the steps that had finished.
- **A worker hears of a cancel at its next heartbeat,** up to a third of the
  step's lease later. The run is over at once; the step's code may carry on
  until then.
- **A step can't be forced to stop.** A step that is no longer its worker's is
  told through its `abortSignal`, at the worker's next heartbeat. Whether it
  stops early is up to its code; either way its result is refused.
- **A workflow has rules it must keep.** It may only wait on `ctx`, and it
  must take the same path every time it is run with the same saved results, so
  the clock, random numbers and anything outside the process belong inside a
  step. Breaking them fails the run where the engine can tell, which is not
  always.
- **`Promise.race` over steps isn't supported.** Which step wins depends on
  which finished first, and that isn't saved: the next time the workflow runs,
  with both finished, the race picks the first one listed. The run fails if
  that changes its path.
- **A workflow's later steps aren't known until it asks for them.** The engine
  can say what a run has done, not what it will do, or which step waited for
  which. A picture of a whole workflow has to come from whoever wrote it.
- **Every step asks the workflow's code to be run again.** A worker runs it
  once to find a step and once to see what comes next, so the work grows with
  the number of steps a run has saved. It is quick (a few milliseconds with a
  thousand saved steps), but a run isn't meant to have hundreds of thousands
  of steps.
- **A step's output must survive being saved as JSON.** The workflow gets back
  what was saved, so `undefined` comes back as `null` and a `Date` as text.
- **The engine can't tell when a workflow's code changes.** If you edit the
  code and leave `version` as it was, workers with either code work on the same
  runs, and a run in progress carries on with the new code.
- **Idle workers ask the database for work every `pollMs`,** whether or not
  there is any.
