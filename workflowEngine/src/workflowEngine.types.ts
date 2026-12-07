import type {
  FailureReason,
  StepKind,
  StepRunStatus,
  WorkflowRunStatus,
} from "./workflowEngine.constants.ts";

/** The settings a step may be given where the function asks for it. */
export interface StepOptions {
  /** How long a worker may go without a heartbeat before the step is given to another worker. */
  leaseMs?: number;
  /** How many times the step may run, counting the first. */
  maxAttempts?: number;
  /** The wait before the first retry, doubling for each one after it. */
  backoffMs?: number;
  /**
   * How long one attempt may take. Past it, the attempt's abortSignal fires,
   * its result is no longer waited for, and it fails like one that threw.
   */
  timeoutMs?: number;
}

/** What a step's function receives when it runs. */
export interface StepRunContext {
  runId: string;
  stepName: string;
  /** Starts at 1. A step runs again, as the next attempt, after it throws or its worker stops sending heartbeats. */
  attempt: number;
  /** The same on every attempt of this step. Pass it to anything with side effects. */
  idempotencyKey: string;
  /**
   * Fires when the result won't be used: the attempt ran past its time limit,
   * the step was given to another worker, or its run finished without it. Only
   * a request to stop early: a result that comes anyway is discarded.
   */
  abortSignal: AbortSignal;
}

/** The code of one step. */
export type StepFunction<Output = unknown> = (step: StepRunContext) => Promise<Output> | Output;

/** What a workflow function receives. */
export interface WorkflowContext<Input = unknown> {
  runId: string;
  /** The input the run was started with. */
  input: Input;
  /**
   * Asks for a step. If the run has already saved this step's output, that
   * output comes back and `fn` is not called. If the step failed for good, a
   * StepFailedError is thrown here, which the function may catch. Otherwise
   * the promise doesn't settle in this replay: the function waits here until
   * it is run again with the step's result.
   *
   * A name may be used once in a run. Steps asked for without waiting in
   * between, as in `Promise.all`, are all asked for together.
   */
  step<Output>(name: string, fn: StepFunction<Output>, options?: StepOptions): Promise<Output>;
  /**
   * Waits for `ms` milliseconds, counted from when the function first asks.
   * No worker is held meanwhile: the function waits here until it is run
   * again after the time has passed, and from then on the sleep is over on
   * every replay.
   *
   * A sleep has a name, as a step does, and a step and a sleep can't share
   * one. `ms` is a whole number, 0 or more.
   */
  sleep(name: string, ms: number): Promise<void>;
  /**
   * Waits for a signal with this name to be sent to the run, with
   * WorkflowEngine.sendSignal, and returns its payload as `{ payload }`. No
   * worker is held meanwhile. A signal sent before the function asked is kept,
   * and returned at once.
   *
   * Every wait has a time limit, `timeoutMs`, counted from when the function
   * first asks. If no signal has come by then, the wait gives up and returns
   * null. Either way the outcome is saved once and is the same on every
   * replay.
   *
   * The name is the signal's name. It is used once in a run, as a step's is,
   * and a step, a sleep and a wait can't share one.
   */
  waitForSignal<Payload = unknown>(
    name: string,
    options: WaitOptions,
  ): Promise<{ payload: Payload } | null>;
}

/** The settings a wait for a signal is given. */
export interface WaitOptions {
  /** How long to wait before giving up. A whole, positive number. Required, so every wait ends. */
  timeoutMs: number;
}

/**
 * A workflow as code. It must take the same path every time it is run with the
 * same saved results, so it may only wait on `ctx`, and anything that can
 * differ between two runs (the clock, random numbers, anything outside the
 * process) belongs inside a step.
 */
export type WorkflowFunction<Input = unknown, Output = unknown> = (
  ctx: WorkflowContext<Input>,
) => Promise<Output> | Output;

/**
 * What a run has saved under one name.
 *
 * For a step: its output, why it failed for good, or `open` for a step the
 * function asked for that hasn't finished.
 *
 * For a sleep: `sleeping` until its time has passed, and `slept` from then on.
 *
 * For a wait: `waiting` until its signal comes or its time runs out, then
 * `received` with the signal's payload, or `timed_out`.
 */
export type SavedStep =
  | { status: "succeeded"; output: unknown }
  | { status: "failed"; reason: FailureReason; error: string }
  | { status: "open" }
  | { status: "sleeping" }
  | { status: "slept" }
  | { status: "waiting" }
  | { status: "received"; payload: unknown }
  | { status: "timed_out" };

/** A step a function asked for, with the settings it gave. */
export interface AskedStep {
  kind: "step";
  name: string;
  options: StepOptions;
}

/** A sleep a function asked for, and for how long. */
export interface AskedSleep {
  kind: "sleep";
  name: string;
  ms: number;
}

/** A wait for a signal a function asked for, and its time limit. */
export interface AskedWait {
  kind: "wait";
  name: string;
  timeoutMs: number;
}

/** Something a function asked for. */
export type Asked = AskedStep | AskedSleep | AskedWait;

/**
 * What a workflow function did when run against what is saved.
 *
 * - `completed`: it returned.
 * - `failed`: it threw, or it broke one of the rules that replaying depends on.
 *   `step` is set when what it threw was a step's failure.
 * - `parked`: it is waiting for steps that haven't finished, sleeps that
 *   aren't over or signals that haven't come. `requested` are the ones nothing
 *   is saved about yet, in the order it asked; `waitingOn` are the names of
 *   everything unfinished it asked for, those included.
 */
export type Decision =
  | { kind: "completed"; output: unknown }
  | { kind: "failed"; reason: FailureReason; error: string; step?: string }
  | { kind: "parked"; requested: Asked[]; waitingOn: string[] };

/** What a replay needs: the function, and the run it is being replayed for. */
export interface ReplayRequest<Input = unknown> {
  run: WorkflowFunction<Input>;
  runId: string;
  input: Input;
  /** Everything the run has saved, by the name of the step, sleep or wait. */
  steps: Record<string, SavedStep>;
}

/**
 * Keeps runs of a workflow from overlapping. Each run's key, worked out from
 * its input, puts it in a group, and only `limit` runs of a group are in
 * progress together.
 */
export interface WorkflowConcurrency<Input = any> {
  /**
   * Computed from a run's input when it starts. Runs with the same key form a
   * group. Null puts the run in no group, so it never waits.
   */
  key: (input: Input) => string | null;
  /** How many runs of a group may be in progress at once. The rest wait for one to finish, oldest first. */
  limit: number;
}

/** The group a run belongs to, as the store is given it. */
export interface RunConcurrency {
  key: string;
  limit: number;
}

/** A workflow as its author writes it, passed to defineWorkflow. */
export interface WorkflowDefinition<Input = any> {
  /** Stable identifier, unique within the registry. */
  name: string;
  /**
   * Any text you choose, such as "1". A run belongs to the version it started
   * on, and only workers with that version work on it, so workers with old
   * code and workers with new never share a run. The engine can't see inside
   * `run`, so this is the only thing that makes a new version: change it when
   * you edit the workflow in a way that runs already in progress couldn't
   * carry on with, such as a step renamed, removed or asked for in a different
   * order. Leave it alone for a fix those runs can pick up.
   */
  version: string;
  /** Keeps runs that share a key from overlapping. Runs are not limited by default. */
  concurrency?: WorkflowConcurrency<Input>;
  /**
   * The workflow's code. It asks for steps with `ctx.step`, and whatever it
   * returns is the run's output. It is run again from the top whenever one of
   * its steps finishes, getting back the results already saved, so it must
   * take the same path each time: see WorkflowFunction.
   */
  run: WorkflowFunction<Input>;
}

/**
 * Runs a run's workflow code against what the run has saved, and says what it
 * did. The engine gives one to the store methods that need it, since the store
 * has rows but not your code. It must be given a run of a workflow, and a
 * version, that this process has.
 */
export type AdvanceRun = (run: {
  /** The workflow's name. */
  workflow: string;
  runId: string;
  input: unknown;
  /** Everything the run has saved, by the name of the step, sleep or wait. */
  steps: Record<string, SavedStep>;
}) => Promise<Decision>;

/** Every workflow an engine knows about, by name. */
export type Registry = Map<string, WorkflowDefinition>;

/**
 * How workers choose their next step.
 *
 * - `sticky`: after finishing a step, a worker takes the next step of the same
 *   run, so a run goes start to finish on one worker. When several steps become
 *   ready at once, it takes the first and leaves the rest to other workers.
 *   Otherwise like `fair`.
 * - `fair`: the step that has been ready the longest, so runs take turns and
 *   move forward together.
 * - `oldest-run-first`: a step from the oldest run, on whichever worker is free.
 */
export type ClaimOrder = "sticky" | "fair" | "oldest-run-first";

/**
 * A step a worker has taken, plus everything needed to run it. Returned by
 * claimStep or completeStep, then passed back to completeStep or failStep.
 */
export interface Claim {
  stepRunId: string;
  /** Used to find the step's code, by running the workflow up to where it asks for this step. */
  stepName: string;
  /** Starts at 1. With workerId, proves this worker still owns the step. */
  attempt: number;
  /** The lease this claim was given, which every heartbeat renews. */
  leaseMs: number;
  /** How long this attempt may take: the step's own limit, or the engine's. */
  timeoutMs: number;
  workerId: string;
  runId: string;
  /** The workflow's name, not its id. */
  workflow: string;
  /** The input the run was started with. */
  input: unknown;
  /** Everything the run had saved when the step was claimed, by step name, this step included. */
  saved: Record<string, SavedStep>;
}

/** Optional details on a row in the events table. */
export interface EventFields {
  /** Step name. Left out for run-level events like run_started. */
  stepName?: string;
  attempt?: number;
  workerId?: string;
  /** Extra JSON, such as a failed step's error message. */
  detail?: unknown;
}

/** A step, sleep or wait of a run, as `getRun` returns it. */
export interface RunStep {
  name: string;
  kind: StepKind;
  status: StepRunStatus;
  /** How many times a step has been claimed. 0 for a sleep or a wait, and for a step no worker has taken yet. */
  attempt: number;
  /** What a step returned, or the payload of the signal a wait took. Null until then, and for a sleep. */
  output: unknown;
  /** The last error, for a step that has failed or is being retried. */
  error: string | null;
  /** Why it failed for good. Set exactly when the status is `failed`. */
  failureReason: FailureReason | null;
  /** When a worker first took it. Null for a sleep or a wait. */
  startedAt: Date | null;
  finishedAt: Date | null;
  /**
   * While it hasn't finished: the moment a step may be claimed, which is later
   * than now for a step waiting to be retried, the moment a sleep is over, or
   * the moment a wait gives up.
   */
  readyAt: Date;
}

/** A run and what it has asked for so far, as `getRun` returns it. */
export interface Run {
  id: string;
  /** The workflow's name. */
  workflow: string;
  /** The version of the workflow the run started on. */
  version: string;
  status: WorkflowRunStatus;
  input: unknown;
  /** What the workflow returned. Null unless the run succeeded. */
  output: unknown;
  /** Why the run failed, in words. Null unless it failed. */
  error: string | null;
  /** Set exactly when the status is `failed`. */
  failureReason: FailureReason | null;
  createdAt: Date;
  /** When its code was first run. Null while the run is queued. */
  startedAt: Date | null;
  /** Null until the run has succeeded, failed or been cancelled. */
  finishedAt: Date | null;
  /** Its steps, sleeps and waits, in the order the workflow asked for them. */
  steps: RunStep[];
}

/** What the engine tells the store about a due schedule's run: the workflow and its concurrency group. */
export interface ScheduledRun {
  /** The workflow the schedule belongs to. */
  definition: WorkflowDefinition;
  /** Worked out by the engine from the schedule's input. See WorkflowStore.startRun. */
  concurrency?: RunConcurrency;
}

/** Names one schedule: the workflow it belongs to, and its own name within that workflow. */
export interface ScheduleName {
  workflow: string;
  name: string;
}

/**
 * Where workflow state lives. The engine only talks to this interface, so a
 * file or another database can replace Postgres by implementing it.
 *
 * Every method must be atomic: a state change and its events are saved
 * together or not at all.
 *
 * What a run does next is decided by its workflow's code, never by the store.
 * **Advancing** a run means: with the run locked, hand everything it has saved
 * to an AdvanceRun and act on the decision. `parked`: make each step it asked
 * for claimable, and save each sleep and wait it asked for. `completed`: the run succeeds, with that output. `failed`: the
 * run fails, for that reason. A run lasts exactly as long as its code, so when
 * it finishes either way, every step it asked for that hasn't finished is
 * stopped: one that hadn't started is skipped, and one that was running fails
 * with the reason `cancelled` and is no longer its worker's, so its next
 * heartbeat fails and its result is refused. Since a run is only ever advanced under its lock, two steps finishing
 * at once are seen one after the other, and a step waiting for both is asked
 * for once.
 *
 * A run in a concurrency group holds one of the group's slots from when it is
 * admitted until it finishes. A run without a slot waits: it isn't marked, so
 * its code doesn't run. Whenever a run in a group finishes, its slot goes to
 * the group's oldest waiting run, which is marked. A group never has more runs
 * holding a slot than its limit, however many start or finish at once.
 *
 * A sleep is saved with the moment it is over, counted from when the run's
 * code first asked for it. Nothing runs it. A run that is waiting for a sleep
 * is marked for that moment, the first of them if it has several, and isn't
 * advanced before. The advance that comes then finds the sleep over, and it
 * stays over. A sleep that isn't over when its run finishes is skipped.
 *
 * A signal sent to a run is saved until a wait takes it. A wait takes the
 * oldest signal of its own name, and a signal is taken once. Each advance
 * first ends the run's waits, signals before time limits: a wait with a signal
 * to take becomes `succeeded` with that signal's payload, and one whose time
 * limit has passed becomes `timed_out`. Neither ever changes again. A run that
 * is waiting is marked for the moment the wait times out, as for a sleep. A
 * wait that isn't over when its run finishes is skipped.
 *
 * A change that leaves work for a worker, a run to advance or a step to claim,
 * saves a `work_ready` message with it, for relayMessages to hand over. A step
 * that will retry can't be claimed until its backoff is over, so its message
 * is held back until then, and so is a sleep's or a wait's time limit's. Work
 * that a worker takes as it is made saves none.
 * Cancelling a run while a worker is running one of its steps saves a
 * `run_cancelled` message with it.
 */
/** A schedule as `engine.schedules.list` returns it. */
export interface Schedule extends ScheduleName {
  /** Five fields, in UTC. Null for a schedule that fires once. */
  cron: string | null;
  /** What each of its runs starts with. */
  input: unknown;
  /** The tick it fires at next, or would if it weren't paused. Null once a one-time schedule has fired. */
  nextFireAt: Date | null;
  /** When it last started a run. Null if it never has. */
  lastFiredAt: Date | null;
  /** Since when it has been paused. Null if it isn't. */
  pausedAt: Date | null;
  /** Why its last try at starting a run failed. Null once it starts one, or its input is changed. */
  lastError: string | null;
  createdAt: Date;
}

export interface WorkflowStore {
  /**
   * Reads a run with its steps, sleeps and waits, all as they were at one
   * moment. Returns null if there is no such run.
   */
  getRun(request: { runId: string }): Promise<Run | null>;
  /**
   * Creates a run and returns its id, saving the workflow's name and version
   * with it if this is the first run of that version. The run has no steps yet: it is marked
   * for a worker to advance, which is when its code first runs. With
   * `concurrency`, which the engine works out from the workflow and the input,
   * the run joins that group, and is only marked once it has a slot.
   * If the caller's idempotencyKey was already used, creates nothing and returns
   * the existing run's id.
   */
  startRun(request: {
    definition: WorkflowDefinition;
    input?: unknown;
    idempotencyKey?: string;
    concurrency?: RunConcurrency;
  }): Promise<string>;
  /**
   * Advances a run that is marked for now or earlier and belongs to one of
   * these workflows, and returns whether there was one. A run that is
   * sleeping, or waiting for a signal, is marked for later, and is left until
   * then. Only a run of a version in
   * `workflows` is taken, and two processes never advance the same run at
   * once. If `advance` throws, nothing changes and the run stays marked.
   */
  advanceRun(request: { workflows: WorkflowDefinition[]; advance: AdvanceRun }): Promise<boolean>;
  /**
   * Claims a ready step belonging to one of these workflows, choosing by order,
   * or returns null if there is none. Only runs started on the same version of
   * a workflow count, so a worker never runs a step with code the run didn't
   * start on. A step waiting to retry isn't claimable until its backoff is
   * over. Two workers must never receive the same step.
   */
  claimStep(request: {
    workerId: string;
    workflows: WorkflowDefinition[];
    order: ClaimOrder;
    defaults: StepDefaults;
  }): Promise<Claim | null>;
  /**
   * Records success, then advances the run in the same transaction. With
   * claimNext, the first step that advance makes claimable goes straight to
   * the same worker, so no other worker can take it in between. `completed` is
   * false if the claim is stale: the step was given to another worker, or its
   * run finished without it. Then nothing else happens.
   */
  completeStep(request: {
    claim: Claim;
    output: unknown;
    claimNext: boolean;
    defaults: StepDefaults;
    advance: AdvanceRun;
  }): Promise<{ completed: boolean; next: Claim | null }>;
  /** Pushes a claim's lease forward by its leaseMs. False if this worker no longer owns the step. */
  extendLease(claim: Claim): Promise<boolean>;
  /**
   * Makes every running step whose lease has expired ready again, so another
   * worker can claim it as the next attempt, or fails the step for good if it
   * has no attempts left and marks its run to be advanced. Returns how many it
   * found. Safe to run from several processes at once.
   */
  sweepExpiredLeases(request: { defaults: StepDefaults }): Promise<number>;
  /**
   * Deletes runs of these workflows that finished more than `retentionMs` ago,
   * by the store's clock, with their steps, events and signals: the ones
   * finished longest first, and no more than a store-defined number in one
   * call, so a backlog is cleared over several calls. A run that hasn't
   * finished is never deleted, and neither is one that was redriven, until it
   * finishes again. Runs of other workflows are left alone. Returns how many
   * runs it deleted.
   */
  deleteFinishedRuns(request: {
    workflows: WorkflowDefinition[];
    retentionMs: number;
  }): Promise<number>;
  /**
   * Records a failure. If `final` is null and the step has attempts left, the
   * step becomes ready again after a backoff (`retryInMs`). Otherwise it fails
   * for good, with `failureReason` saying why, and the run is advanced in the
   * same transaction: its code is handed the failure, and either catches it and
   * carries on or fails the run. `recorded` is false if the claim is stale.
   */
  failStep(request: {
    claim: Claim;
    error: string;
    final: FinalFailure | null;
    defaults: StepDefaults;
    advance: AdvanceRun;
  }): Promise<{
    recorded: boolean;
    retryInMs: number | null;
    failureReason: FailureReason | null;
  }>;
  /**
   * Resumes a run that was cancelled, or failed for a reason in REDRIVABLE_FAILURE_REASONS.
   * Steps that succeeded keep their outputs, sleeps that were over stay over,
   * and waits that got their signal keep its payload. Everything else is
   * removed, a wait that timed out included, and is asked for again, as a new
   * one, when the workflow's code gets back to it. The run is queued again and marked to be advanced. A run in a group
   * gave up its slot when it failed, so it goes back in line, and waits if the
   * group is full. Returns false, changing nothing, for any other run.
   */
  redriveRun(request: { runId: string }): Promise<boolean>;
  /**
   * Stops a run that hasn't finished, and returns whether it did. The run
   * becomes `cancelled` at once and its workflow's code is not run again. Its
   * unfinished steps are stopped as when a run finishes, and if it held a slot
   * in a concurrency group, the slot goes to the oldest waiting run. If a
   * worker was running one of its steps, a `run_cancelled` message is saved
   * for it. Returns false, changing nothing, for a run that has finished or
   * doesn't exist.
   */
  cancelRun(request: { runId: string }): Promise<boolean>;
  /**
   * Saves a signal for a run that hasn't finished, and returns whether it did.
   * If the run is waiting for a signal of this name, it is marked to be
   * advanced now. Otherwise the signal is kept until the run's code asks for
   * it. Returns false, saving nothing, for a run that has finished or doesn't
   * exist.
   */
  sendSignal(request: { runId: string; name: string; payload: unknown }): Promise<boolean>;
  /** Reads the schedules of these workflows, ordered by workflow and then name. Schedules of other workflows are left out. */
  listSchedules(request: { workflows: WorkflowDefinition[] }): Promise<Schedule[]>;
  /**
   * Saves a schedule of a workflow, named by the workflow's name. With `cron`
   * it repeats, and its first run is at the next tick after now. With `at` it
   * fires once, at that moment. Returns false, saving nothing, if the workflow
   * already has a schedule with this name. Throws InvalidScheduleError, saving
   * nothing, if `at` is not after now.
   */
  createSchedule(
    request: ScheduleName & { cron?: string; at?: Date; input: unknown },
  ): Promise<boolean>;
  /**
   * Changes a schedule. A `cron` that differs from the saved one reschedules it
   * to the next tick after now. An `input` alone leaves its next run where it
   * was, and clears the schedule's saved error. An `at` moves a one-time
   * schedule's moment. Returns false, changing
   * nothing, if there is no such schedule, or if it is a one-time schedule that
   * has already fired. Throws InvalidScheduleError if `cron` is given for a
   * one-time schedule, if `at` is given for a repeating one, or if `at` is not
   * after now.
   */
  updateSchedule(
    request: ScheduleName & { cron?: string; at?: Date; input?: unknown },
  ): Promise<boolean>;
  /**
   * Removes a schedule. The runs it started stay, untouched, with their
   * `scheduled_for` and the schedule's id. Returns false if there is no such
   * schedule.
   */
  deleteSchedule(request: ScheduleName): Promise<boolean>;
  /**
   * Pauses or resumes a schedule. A paused schedule fires nothing. Resuming a
   * repeating schedule continues from the next tick after now, with no run for
   * the ticks skipped; resuming a one-time schedule leaves its moment as it was,
   * so one whose moment passed fires on the next round. Returns false, changing
   * nothing, if there is no such schedule or it is already in that state.
   */
  setSchedulePaused(request: ScheduleName & { paused: boolean }): Promise<boolean>;
  /**
   * Starts a run for each due, unpaused schedule of these workflows, and moves
   * it on to its next tick; a one-time schedule has none afterwards. A schedule
   * starts one run per tick however many processes call this at once. If ticks
   * were missed, it starts one run and resumes from now. A tick that comes due
   * while a run the schedule started hasn't finished starts nothing: it records
   * a `schedule_tick_skipped` event on that run and the schedule moves on to its
   * next tick. `scheduledRunFor` is called for each run to start with the
   * schedule's workflow, name and input, and returns the workflow and the run's
   * concurrency group. If it throws, no run is started: the error's message is
   * saved on the schedule as its `last_error`, the schedule stays due to be
   * tried again on the next call, and the schedules due after it still fire.
   * Starting a run clears the schedule's `last_error`. Schedules of other
   * workflows are left alone. Returns how many runs it started; skipped ticks
   * and failed schedules aren't counted.
   */
  fireDueSchedules(request: {
    workflows: WorkflowDefinition[];
    scheduledRunFor: (schedule: ScheduleName & { input: unknown }) => ScheduledRun;
  }): Promise<number>;
  /**
   * Hands the saved messages that are due to `publish` and removes them. Any
   * number of waiting `work_ready` messages are published as one, and one
   * `run_cancelled` for each run that has any. If `publish` throws, they stay saved for the next call, so a message can be published
   * more than once but is never lost. Safe to call from several processes at
   * once. Returns how many saved messages it removed.
   */
  relayMessages(request: { publish: (message: EngineMessage) => Promise<void> }): Promise<number>;
  /** Releases connections or file handles. */
  close(): Promise<void>;
}

/**
 * What the orchestrator tells workers. A message is a hint and never an
 * instruction: a worker acts on one by asking the store, which decides. So a
 * message may arrive more than once, or with nothing behind it, and do no harm.
 *
 * - `work_ready`: there may be a run to advance or a step to claim. It doesn't
 *   say which.
 * - `run_cancelled`: this run was cancelled while a worker was running one of
 *   its steps. That worker sends the step's heartbeat at once, which tells it
 *   the step is no longer its own.
 */
export type EngineMessage = { type: "work_ready" } | { type: "run_cancelled"; runId: string };

/**
 * Carries messages from the orchestrator to the workers, across processes. The
 * engine only talks to this interface, so something other than Postgres can
 * carry them by implementing it.
 *
 * Only the orchestrator publishes, from what the store has saved (see
 * WorkflowStore.relayMessages), and only workers subscribe.
 *
 * A message may be lost: an idle worker also looks for work by itself every
 * 30 seconds, and a worker running a step hears it was cancelled at its next
 * heartbeat. An implementation that knows it may have missed one, after a
 * lost connection say, should tell its subscribers `work_ready` itself.
 */
export interface MessageBroker {
  /**
   * Sends a message to every subscriber, in this process and in others. Throws
   * if it couldn't be sent, so that the message stays saved.
   */
  publish(message: EngineMessage): Promise<void>;
  /** Calls the listener for each message published from now on, until close. */
  subscribe(listener: (message: EngineMessage) => void): Promise<void>;
  /** Releases connections. */
  close(): Promise<void>;
}

/**
 * Why a worker knows a failure must not be retried: the step threw a
 * NonRetryableError, or the workflow's code never asked for the step when the
 * worker ran it to find the step's code. The store works out the other reasons
 * itself.
 */
export type FinalFailure = Extract<FailureReason, "non_retryable" | "unknown_step">;

/**
 * The engine-wide values for whatever a step doesn't set itself. The store needs
 * them to set leases, schedule retries, cap attempts and tell a worker a
 * step's time limit.
 */
export interface StepDefaults {
  leaseMs: number;
  maxAttempts: number;
  backoffMs: number;
  maxBackoffMs: number;
  timeoutMs: number;
}

/** How an engine instance behaves. */
export interface WorkflowEngineSettings {
  /**
   * How often the orchestrator hands saved messages to the message broker.
   * A worker hears about new work up to this long after it appears.
   */
  relayIntervalMs: number;
  /**
   * How long a worker, or the orchestrator's relay, waits after an unexpected
   * error, such as a lost connection.
   */
  errorBackoffMs: number;
  /** How long close waits for running steps before force closing. */
  closeTimeoutMs: number;
  /** How workers choose their next step. See ClaimOrder. */
  claimOrder: ClaimOrder;
  /** The lease for steps that don't set their own. See StepOptions.leaseMs. */
  leaseMs: number;
  /**
   * How often the orchestrator does its rounds: sweeping expired leases and
   * starting due scheduled runs, and deleting runs older than retentionMs.
   */
  sweepIntervalMs: number;
  /** How many times a step may run, for steps that don't set their own. See StepOptions.maxAttempts. */
  maxAttempts: number;
  /** The first retry's wait, for steps that don't set their own. See StepOptions.backoffMs. */
  backoffMs: number;
  /** The longest a retry ever waits, however many attempts came before. */
  maxBackoffMs: number;
  /**
   * How long one attempt of a step may take, for steps that don't set their
   * own. See StepOptions.timeoutMs. It has no default: createWorkflowEngine
   * must be given one, so every step has a limit.
   */
  timeoutMs: number;
  /**
   * How long a run is kept after it has finished. Once that long has passed,
   * the orchestrator deletes the run, with its steps, events and signals. It
   * has no default: an engine not given one deletes nothing. A run that hasn't
   * finished is never deleted, however old it is.
   */
  retentionMs?: number;
}

/** The settings createWorkflowEngine takes: timeoutMs, and any others to change from their defaults. */
export type WorkflowEngineSettingsInput = Partial<WorkflowEngineSettings> &
  Pick<WorkflowEngineSettings, "timeoutMs">;

/** A running configuration of the engine: its workflows, its storage, its message broker and its settings. */
export interface WorkflowEngine {
  readonly registry: Registry;
  readonly settings: WorkflowEngineSettings;
  /**
   * Starts a run of one of this engine's workflows, by name, and returns its
   * id. Throws UnknownWorkflowError, creating nothing, for any other name. If
   * the workflow has `concurrency`, the run waits its turn in its group. See
   * WorkflowStore.startRun for idempotencyKey.
   */
  startRun(request: {
    workflow: string;
    input?: unknown;
    idempotencyKey?: string;
  }): Promise<string>;
  /** Resumes a failed or cancelled run from the steps that didn't succeed. See WorkflowStore.redriveRun. */
  redriveRun(runId: string): Promise<boolean>;
  /**
   * Reads a run: its status, input, output and failure, and the steps, sleeps
   * and waits it has asked for so far, in order. Null if there is no such run.
   * It reads what is saved and changes nothing.
   */
  getRun(runId: string): Promise<Run | null>;
  /** Stops a run that hasn't finished. See WorkflowStore.cancelRun. */
  cancelRun(runId: string): Promise<boolean>;
  /**
   * Sends a signal to a run, for its workflow's `ctx.waitForSignal(name)`.
   * `payload` is what the wait returns; it is saved as JSON. Returns false,
   * sending nothing, for a run that has finished or doesn't exist. Throws if
   * the name is empty. See WorkflowStore.sendSignal.
   */
  sendSignal(request: { runId: string; name: string; payload?: unknown }): Promise<boolean>;
  /**
   * Runs a worker until the engine is closed. It does two jobs, one at a time:
   * running the code of runs that are marked for it, and claiming and running
   * steps. With nothing to do, it waits to be told there is work, through the
   * message broker, and looks by itself every 30 seconds in case a message
   * was lost.
   */
  runWorker(options?: { workerId?: string }): Promise<void>;
  /**
   * Runs the orchestrator until the engine is closed. Every sweepIntervalMs it
   * does two jobs: it makes steps whose worker stopped sending heartbeats ready
   * again, or fails them for good if they have no attempts left, and it starts
   * a run for each schedule of this engine's workflows that is due and not
   * paused. And every relayIntervalMs it hands the store's saved messages to
   * the message broker, which is how workers hear there is work.
   */
  runOrchestrator(): Promise<void>;
  /**
   * Schedules start runs of a workflow by the clock. They live in the store, not
   * in the workflow's definition, and are not part of a workflow's version. A
   * schedule has a name, unique within its workflow, and the input each of its
   * runs starts with (an empty object by default). Its runs start on whatever
   * version of the workflow the firing orchestrator has.
   *
   * A schedule never has two of its runs going at once. A tick that comes due
   * while a run the schedule started hasn't finished starts nothing, and isn't
   * made up later: that run gets a `schedule_tick_skipped` event and the
   * schedule waits for its next tick. Only the schedule's own runs count, not
   * runs started by a call or by another schedule, and a run counts until it has
   * succeeded, failed or been cancelled, so one waiting in a concurrency group
   * counts, and so does one that was redriven.
   *
   * A schedule's input is tried on the workflow's concurrency key function when
   * it is saved, and refused if the function throws. If the function throws
   * when the schedule is due, which takes a change to the workflow's code, no
   * run is started: the error is saved on the schedule, which is tried again
   * every sweepIntervalMs. Other schedules fire as usual.
   *
   * Every method that names a schedule throws UnknownWorkflowError for a
   * workflow this engine doesn't have, and InvalidScheduleError for a request
   * that can't be a schedule (see that class).
   */
  readonly schedules: {
    /**
     * Reads the schedules of this engine's workflows, ordered by workflow and
     * then name: what each is set to, when it fires next, whether it is paused,
     * and the error of its last try if that failed. It changes nothing.
     */
    list(): Promise<Schedule[]>;
    /**
     * Saves a schedule, with exactly one of `cron` (repeats; five fields, in UTC:
     * minute, hour, day of month, month, day of week) and `at` (fires once, at
     * that moment, which must be in the future). Returns false, saving nothing,
     * if the workflow already has a schedule with this name. See
     * WorkflowStore.createSchedule.
     */
    create(request: ScheduleName & { cron?: string; at?: Date; input?: unknown }): Promise<boolean>;
    /**
     * Changes a schedule's `cron`, `at` or `input`; at least one is needed. A new
     * cron reschedules from now, and an input alone keeps the next tick. Returns
     * false if there is no such schedule, or if it fires once and already has.
     * Throws if `cron` is given for a one-time schedule or `at` for a repeating
     * one. See WorkflowStore.updateSchedule.
     */
    update(request: ScheduleName & { cron?: string; at?: Date; input?: unknown }): Promise<boolean>;
    /** Removes a schedule. The runs it started stay, keeping its id. False if there is no such schedule. */
    delete(request: ScheduleName): Promise<boolean>;
    /** Stops a schedule from firing; it skips its ticks. False if it is missing or already paused. */
    pause(request: ScheduleName): Promise<boolean>;
    /**
     * Lets a paused schedule fire again, from the next tick after now with no
     * catch-up run. False if it is missing or not paused. See
     * WorkflowStore.setSchedulePaused.
     */
    resume(request: ScheduleName): Promise<boolean>;
  };
  /**
   * Stops workers from claiming more steps, waits for the steps they are running
   * for up to closeTimeoutMs, then closes the message broker and the store. Safe
   * to call more than once.
   *
   * With force, closes without waiting. A step still running when the store
   * closes can't be interrupted, so its result is lost; once its lease expires,
   * the orchestrator gives it to another worker.
   */
  close(options?: { force?: boolean }): Promise<void>;
}
