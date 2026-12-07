# Guarantees

What the engine promises. Each guarantee is backed by a test in
`workflowEngine/tests/`.

A workflow is code: a function that asks for steps and returns the run's
output. Workers run that code: the workflow's, to see what it asks for next,
and the steps'. The guarantees about recovering lost steps, about schedules,
about retention and about relaying messages are kept by the orchestrator, so
they hold while at least one orchestrator is running.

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
  doesn't quietly do something else.** If the code doesn't ask again for a
  step, sleep or wait the run has saved, asks for one of them under a name it
  used for another before, or waits on something that isn't a step, a sleep or
  a signal, the run fails with `nondeterministic`. That happens when the code changed under the run
  without a new `version`, or decides on something that isn't saved.
- **A step, sleep or wait needs a name, used once in a run, and settings that
  make sense.** No two of them can share a name. Otherwise the run fails with
  `workflow_error`.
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
  It is told the run was cancelled and sends a heartbeat at once. The
  heartbeat fails, the step's `abortSignal` fires, and what it returns is
  refused.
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
  events. A step that is asked for again gets a new row, with its attempts
  counted from 1, so its earlier attempts are only in the events.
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
- **A workflow needs no registering.** The first run of a version saves its
  name and version with the run, and runs started at the same moment share
  that one row.
- **A run records the version it started on.** Its `workflow_version` is the
  definition's `version` at that moment and never changes, whatever is
  deployed later.
- **A run is created whole or not at all,** and so is every change after it:
  a step's result, what the workflow asked for next and the events that say so
  are saved in one transaction.
- **The history matches the state.** Every state change writes its event in
  the same transaction.
- **A run can be read back by its id.** `engine.getRun(runId)` returns its
  status, input, output and failure, with the steps, sleeps and waits it has
  asked for so far, in order, or null if there is no such run. Everything in
  it is from one moment, and reading changes nothing.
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

## Schedules

- **Schedules are created and changed through the engine, and survive
  restarts.** `engine.schedules` creates, updates, pauses, resumes and
  deletes them. Each is a row in the database, not part of a workflow's
  definition or version, so restarting, or deploying a new version, never
  changes one.
- **Schedules can be read through the engine.** `engine.schedules.list()`
  returns the schedules of the engine's workflows, ordered by workflow and
  name: what each is set to, when it fires next and last fired, since when it
  has been paused, and its `last_error`.
- **A schedule starts one run per tick, however many orchestrators are
  running.** An orchestrator locks the due schedule's row (skipping rows another
  has locked, such as one being edited), and the run and the move to the next
  tick commit together. A unique constraint on the schedule and tick backs it:
  if the lock were ever wrong, the second run would fail to insert rather than
  run twice.
- **A schedule fires once or repeats, never both.** A schedule with an `at`
  starts one run at that moment and then has no next tick; it never fires
  again. One with a `cron` repeats. An `at` in the past is rejected.
- **A schedule never has two of its runs going at once.** A tick that comes
  due while a run the schedule started hasn't finished starts nothing, and
  isn't made up later; the schedule waits for its next tick. That run gets a
  `schedule_tick_skipped` event naming the schedule and the tick, so its
  history shows every tick it held back. Only the schedule's own runs count,
  and a run counts until it has succeeded, failed or been cancelled, so one
  waiting in a concurrency group counts, and so does one that was redriven.
- **A paused schedule skips its ticks.** It starts nothing while paused, and
  resuming continues from the next tick after now, with no run for the ticks it
  skipped. A one-time schedule has no other tick to skip to, so one paused
  through its moment fires when it is resumed.
- **A change to a schedule's cron takes effect from now.** The next tick is the
  first one after the change; changing only the input keeps the next tick.
- **Ticks missed while no orchestrator was running start one run,** for the
  oldest missed tick, not one each. The schedule then resumes from now. A
  one-time schedule missed this way fires once when an orchestrator returns.
- **An orchestrator only fires schedules of its own workflows.** A schedule of
  a workflow it doesn't have is left alone, without an error.
- **A scheduled run is an ordinary run.** It goes through the same code as
  `startRun`, so concurrency groups, cancelling, redriving and events apply to
  it, and it records the version of the workflow its orchestrator had. The one
  difference is that it holds back its schedule's next tick until it finishes.
- **A request that can't be a schedule is refused,** with an
  `InvalidScheduleError`, and nothing changes: a cron that can't be read or
  never fires, both or neither of `cron` and `at`, an empty name, a change
  from one kind of schedule to the other, or an input the workflow's
  concurrency `key` function throws for.
- **A schedule that can't start its run doesn't hold up the others.** If the
  workflow's `key` function throws when a schedule is due, no run is started
  and the error's message is saved on the schedule, as `last_error`. The
  schedule stays due and is tried again every `sweepIntervalMs`; when it
  works, it starts one run, for the tick it first came due at. `last_error` is
  cleared when the schedule starts a run or its input is changed.

## Sleeps

- **A workflow can wait for an amount of time, and no worker is held while it
  does.** `ctx.sleep(name, ms)` saves the sleep with the moment it is over.
  Nothing runs it and nothing can claim it.
- **A sleep is counted from when the workflow first asks for it,** by the
  database's clock. Running the code again doesn't start it again.
- **A sleeping run isn't advanced before its time.** It is marked for the
  moment its sleep is over, or the first of them if it has several, and
  workers pass over it until then.
- **A sleep is never shorter than asked.** It is over at the first advance of
  its run after its time has passed, and from then on it is over on every
  replay.
- **A sleep's message is saved with it,** and held back until the moment the
  sleep is over, so a waiting worker is told then.
- **Steps asked for beside a sleep run meanwhile.** A step that finishes
  advances the run as usual, which leaves the sleep as it is and the run still
  marked for when the sleep is over.
- **A sleep that isn't over when its run finishes or is cancelled is
  `skipped`,** and the run is never woken for it.
- **A redriven run keeps the sleeps that were over.** One that wasn't is asked
  for again and sleeps its full time from then.
- **A sleep can be any whole number of milliseconds, 0 or more.** Anything
  else fails the run with `workflow_error`.
- **A sleep's length is fixed when the workflow asks for it.** It can't be cut
  short or made longer, except by cancelling the run. A wait is what ends
  early: when its signal comes.

## Signals

- **A workflow can wait for a signal, and no worker is held while it does.**
  `ctx.waitForSignal(name, { timeoutMs })` saves the wait. Nothing runs it and nothing can
  claim it. `engine.sendSignal({ runId, name, payload })` sends the signal.
- **A signal sent to a run that hasn't finished is saved,** whether or not the
  run is waiting for it yet. One sent before the workflow asks is handed over
  when it asks.
- **A signal sent to a run that has finished, or doesn't exist, is refused.**
  `sendSignal` returns false and saves nothing.
- **A signal is handed to one wait, once.** A wait takes the oldest saved
  signal of its own name, and the wait returns `{ payload }`, with the payload
  the signal was sent with, or null if it was sent with none.
- **A signal no wait takes stays saved, unread.** Nothing reports a signal
  whose name no wait of the run ever asks for.
- **A signal a run is waiting for makes it advance now.** The run is marked
  and a `work_ready` message is saved, in the transaction that saves the
  signal.
- **Every wait has a time limit, and gives up when it passes.** `timeoutMs`
  is required. It is counted from when the workflow first asks, by the
  database's clock, and a wait that reaches it returns null. The run is marked
  for that moment, with a message held back until then, as for a sleep.
- **A wait ends once, and stays as it ended.** Received or timed out, it is
  the same on every replay. A signal that comes after a wait timed out is not
  handed to that wait; it stays saved.
- **A signal beats a time limit that passed at the same advance.** If both
  have happened by the time the run is advanced, the wait takes the signal.
- **A wait that isn't over when its run finishes or is cancelled is
  `skipped`.**
- **A redriven run keeps the waits that got their signal,** with their
  payloads. One that timed out is asked for again, with its full time limit,
  and takes a signal that was saved in the meantime.
- **`timeoutMs` is a whole, positive number of milliseconds.** Anything else,
  or none, fails the run with `workflow_error`.

## Retention

- **Nothing is deleted unless the engine is told how long to keep runs.**
  `retentionMs` has no default. An engine without it keeps every run.
- **A run is deleted once it has been finished for `retentionMs`,** with its
  steps, events and signals. The orchestrator does it every `sweepIntervalMs`,
  the runs finished longest first, up to a thousand a round.
- **A run that hasn't finished is never deleted,** however old it is: queued,
  running, sleeping or waiting. A redriven run is kept until it finishes
  again, and then for `retentionMs` more.
- **An orchestrator only deletes runs of its own workflows.**
- **A deleted run is gone.** It can't be redriven, and its idempotency key
  starts a new run.
- **`retentionMs` is a whole, positive number of milliseconds.** An engine
  can't be created with anything else.

## Messages

- **Work for a worker and its message are saved together.** Whenever a change
  leaves a run to advance or a step to claim, the store saves a `work_ready`
  row in the `outbox` table in the same transaction. If the change isn't saved,
  neither is the message, and the other way round.
- **A `work_ready` message says only that there is work.** It names no run and
  no step, so it never decides who does what: claiming does.
- **Work a worker already holds gets no message.** A step its worker takes in
  the same transaction that made it ready saves none. Neither does a change
  that makes no work: a run that waits for its group, a run that finishes or
  is cancelled without freeing a slot another run is waiting for, a late
  result that is refused.
- **A retry's message waits with it.** It is saved with the failure, and is due
  at the moment the step can be claimed again. A sleep's message waits the
  same way, until the sleep is over, and so does the message for a wait's time
  limit.
- **The orchestrator relays every saved message, at least once.** Every
  `relayIntervalMs` it hands the due messages to the message broker and
  deletes them, in one transaction. If publishing fails, they stay saved and
  are tried again. A message can be published twice, never lost before it is
  published.
- **Any number of waiting `work_ready` messages are published as one.** They
  all mean the same thing, so a backlog of thousands costs one publish.
- **Cancelling a run a worker is working on saves a `run_cancelled` message,**
  naming the run, in the cancel's own transaction. A cancel that cuts off no
  running step saves none. The relay publishes one for each run.
- **A worker told its step's run was cancelled asks the store at once.** It
  sends the step's heartbeat without waiting for the next one, and the
  heartbeat's answer is what fires the step's `abortSignal`. A worker running
  a step of another run, or no step, does nothing.
- **Several orchestrators relay safely.** Each saved message is removed by one
  of them.
- **A worker with nothing to do waits to be told.** It asks the store for work
  when a `work_ready` message arrives, and has no timer that makes it ask
  sooner. A message that arrives while it is asking makes it ask again, so the
  work the message is about is never missed.
- **A lost message makes work late, not stuck.** A worker also looks for work
  by itself every 30 seconds. And the Postgres broker, after losing its
  listening connection, connects again and tells its workers to look.
- **A message decides nothing.** A worker that hears one asks the store: for
  work, through its ordinary loop, or whether a step is still its own. A
  repeated message, or one with nothing behind it, changes nothing.
- **The Postgres broker's listening connection must reach Postgres directly,**
  not through a pooler that hands out connections per transaction.
- **A worker can't start while the broker can't be reached.** `runWorker`
  throws the connection error.

## Limitations

The most serious first.

- **A workflow has rules it must keep, and the engine can't always tell when
  it doesn't.** It may only wait on `ctx`, and it must take the same path
  every time it is run with the same saved results, so the clock, random
  numbers and anything outside the process belong inside a step. Breaking
  them fails the run where the engine can tell, which is not always.
- **The engine can't tell when a workflow's code changes.** If you edit the
  code and leave `version` as it was, workers with either code work on the same
  runs, and a run in progress carries on with the new code.
- **The engine can't make a step's side effects safe to repeat.** It retries;
  each step has to recognise a repeat itself, with its idempotency key.
- **A step's code can't be forced to stop.** A step that has timed out, or is
  no longer its worker's, is told through its `abortSignal`: at once for a time
  limit, and when a heartbeat finds out for a cancel, a lost lease, or a run
  that finished or was redriven without it. Whether it stops is up to its
  code. One that ignores the signal carries on in its worker, alongside
  whatever the worker does next. Either way its result isn't saved.
- **A cancelled run can't clean up after itself.** Its code isn't run again,
  so nothing undoes the steps that had finished.
- **`Promise.race` isn't supported.** Which side wins depends on which finished
  first, and that isn't saved: the next time the workflow runs, with both
  finished, the race picks the first one listed. The run fails if that changes
  its path. So a sleep can't be used as a time limit on a step or a wait; each
  has its own `timeoutMs`.
- **Without an orchestrator running, nothing is recovered or scheduled, and
  the rest is late.** A step whose worker died stays `running`, and no
  schedule fires. Messages stay in the outbox, so workers find work, and
  sleeps and time limits that are over, on their own look every 30 seconds.
  A running step hears of a cancel at its next heartbeat, up to a third of its
  lease later.
- **A step that blocks the event loop loses its lease and its time limit.**
  Heartbeats and the time limit are timers in the worker, and can't run while
  the step's code doesn't pause. A step blocked for longer than its lease is
  taken for lost and runs again. Give heavy synchronous steps a longer
  `leaseMs`.
- **A run keeps its group's slot until it finishes,** also while it sleeps or
  waits for a signal. The runs waiting behind it wait for as long as it takes.
  Every step, sleep and wait has an end, but a run as a whole has no time
  limit.
- **A run waits for a given signal name once.** A wait's name is the signal's
  name, and a name is used once in a run. To wait for the same kind of signal
  again, put a counter in the name and send the signal under that name.
- **A workflow can't start another workflow and wait for it.**
- **Schedule times are UTC and to the minute.** A one-time schedule's `at` is
  used as given.
- **A step's output must survive being saved as JSON.** The workflow gets back
  what was saved, so `undefined` comes back as `null` and a `Date` as text.
- **Every step asks the workflow's code to be run again.** A worker runs it
  once to find a step and once to see what comes next, so the work grows with
  the number of steps a run has saved. It is quick (a few milliseconds with a
  thousand saved steps), but a run isn't meant to have hundreds of thousands
  of steps.
- **Nothing happens exactly on time.** A worker hears about work, a signal or
  a cancel up to `relayIntervalMs` after it is saved, 100ms by default. A
  sleep or a wait's time limit ends up to that long after its moment, never
  before. A scheduled run starts up to `sweepIntervalMs` after its minute.
