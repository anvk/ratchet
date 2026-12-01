# Guarantees

What the engine promises. Each guarantee is backed by a test in
`workflowEngine/tests/`.

A workflow is code: a function that asks for steps and returns the run's
output. Workers run that code: the workflow's, to see what it asks for next,
and the steps'.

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
  throws, the run fails with that error. Either way the run is over at once:
  every step it asked for that hasn't finished becomes `skipped`, and the
  result of one that was still running is refused when it comes.
- **A step that fails is thrown into the workflow, where it asked for the
  step.** As a `StepFailedError`, with the step's name and message. The
  workflow may catch it and carry on, for example to undo earlier work. If it
  doesn't, the run fails with that message.
- **A workflow that takes a different path than before fails its run, it
  doesn't quietly do something else.** If the code doesn't ask again for a step
  the run has saved, or waits on something that isn't a step, the run fails.
  That happens when the code changed under the run without a new `version`, or
  decides on something that isn't saved.
- **A step needs a name, used once in a run.** Otherwise the run fails.
- **A step is found by running the workflow up to it.** A worker that claims a
  step runs the workflow's code, with the results saved when it claimed, until
  the code asks for that step, and runs the function given there. If the code
  never asks, the step fails.

## Steps and runs

- **One worker holds a step at a time.** Competing workers never claim the same
  step.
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
- **A step's idempotency key never changes.** It is `runId:stepName`, for
  passing to anything with side effects.
- **A worker told to stop finishes the step it is on.** It claims nothing
  more, and the engine closes when the step is saved, or after
  `closeTimeoutMs`.
- **Claim order is a preference, never a requirement.** With `sticky`, a run
  stays on the worker that started it while that worker is free; any worker
  can still carry it on.

## Limitations

- **A worker killed mid-step leaves that step `running` for ever.** Nothing
  notices the worker is gone, so the run never finishes.
- **Nothing is tried twice.** A step that throws once has failed, and unless
  the workflow catches that, so has the run.
- **A step can run for as long as it likes.** Nothing cuts it off.
- **A run can't be stopped or resumed from outside.** It ends when its code
  does.
- **A skipped step that was running keeps running.** Its worker isn't told the
  result is no longer wanted; the result is refused when it arrives.
- **A workflow has rules it must keep.** It may only wait on `ctx`, and it
  must take the same path every time it is run with the same saved results, so
  the clock, random numbers and anything outside the process belong inside a
  step. Breaking them fails the run where the engine can tell, which is not
  always.
- **`Promise.race` over steps isn't supported.** Which step wins depends on
  which finished first, and that isn't saved: the next time the workflow runs,
  with both finished, the race picks the first one listed. The run fails if
  that changes its path.
- **A workflow's later steps aren't known until it asks for them.** A run can
  show what it has done, not what it will do. The dashboard draws a run's steps
  in the order it asked for them, so steps asked for together look as if they
  ran in a row.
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
