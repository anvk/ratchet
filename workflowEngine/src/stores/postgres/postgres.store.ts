import { sql, type ExpressionBuilder } from "kysely";
import { db, type DB, type Tx } from "./db/index.ts";
import { nextFireAfter } from "../../workflowEngine.cron.ts";
import { InvalidScheduleError } from "../../workflowEngine.errors.ts";
import { canRedrive, errorMessage, retryDelayMs } from "../../workflowEngine.utils.ts";
import type { FailureReason, StepKind, StepRunStatus } from "../../workflowEngine.constants.ts";
import type {
  AdvanceRun,
  Asked,
  Claim,
  ClaimOrder,
  Decision,
  EngineMessage,
  EventFields,
  FinalFailure,
  Run,
  RunConcurrency,
  SavedStep,
  Schedule,
  ScheduledRun,
  ScheduleName,
  StepDefaults,
  WorkflowDefinition,
  WorkflowStore,
} from "../../workflowEngine.types.ts";

// Every state change calls this inside its own transaction, so the history
// can never disagree with the current state.
async function emit({
  trx,
  runId,
  type,
  stepName,
  attempt,
  workerId,
  detail,
}: { trx: Tx; runId: string; type: string } & EventFields) {
  await trx
    .insertInto("events")
    .values({
      run_id: runId,
      step_name: stepName ?? null,
      type,
      attempt: attempt ?? null,
      worker_id: workerId ?? null,
      detail: detail === undefined ? null : JSON.stringify(detail),
    })
    .execute();
}

/** A timestamp this many milliseconds from now, by the database's clock. */
const fromNow = (ms: number) => sql<Date>`now() + (${ms}::bigint * interval '1 millisecond')`;

/** The names of these workflows, for finding rows that belong to any version of them. */
const namesOf = (workflows: WorkflowDefinition[]) => workflows.map((workflow) => workflow.name);

/**
 * Sorts rows into the order their workflow asked for them. An UPDATE hands
 * back the rows it changed in no particular order.
 */
const byPosition = (a: { position: number }, b: { position: number }) => a.position - b.position;

/**
 * Matches the step a claim is for, while that claim still owns it: still
 * running, for the same worker, on the same attempt. It no longer does once
 * the step's lease expired and it was made ready again, or its run finished
 * without it.
 */
const ownedBy = (claim: Claim) => (eb: ExpressionBuilder<DB, "step_runs">) =>
  eb.and([
    eb("id", "=", claim.stepRunId),
    eb("status", "=", "running"),
    eb("worker_id", "=", claim.workerId),
    eb("attempt", "=", claim.attempt),
  ]);

/**
 * Saves a `work_ready` message: there is something for a worker to do, a run
 * to advance or a step to claim. Every change that makes such work calls this
 * inside its own transaction, so the work and its message are saved together
 * or not at all. `inMs` holds the message back, for a step that can't be
 * claimed until its backoff is over.
 *
 * The message doesn't say which run or step. It is saved only for work no
 * worker already holds: a step its worker takes in the same transaction gets
 * none.
 */
async function announceWork({ trx, inMs = 0 }: { trx: Tx; inMs?: number }) {
  await trx
    .insertInto("outbox")
    .values({ type: "work_ready", available_at: fromNow(inMs) })
    .execute();
}

/**
 * Saves a `run_cancelled` message, in the transaction that cancels the run:
 * a worker running one of the run's steps should ask now whether the step is
 * still its own, and not wait for its next heartbeat.
 */
async function announceCancel({ trx, runId }: { trx: Tx; runId: string }) {
  await trx.insertInto("outbox").values({ type: "run_cancelled", run_id: runId }).execute();
}

/**
 * Matches the rows of `workflows` (as `w`) that are one of these workflows at
 * the version this process has. A worker's claims are limited by it, so it never
 * works on a run started on code it doesn't have.
 */
const versionIn = (workflows: WorkflowDefinition[]) =>
  sql<boolean>`(w.name, w.version) IN (${sql.join(
    workflows.map((workflow) => sql`(${workflow.name}, ${workflow.version})`),
  )})`;

/**
 * Marks a run as needing its workflow's code run again. For changes made where
 * that code can't be run: by a process that isn't a worker, such as the
 * orchestrator or whoever starts a run.
 */
async function markForAdvance({ trx, runId }: { trx: Tx; runId: string }) {
  await trx
    .updateTable("workflow_runs")
    .set({ advance_at: sql<Date>`clock_timestamp()` })
    .where("id", "=", runId)
    .execute();
  await announceWork({ trx });
}

/**
 * Takes the lock of one concurrency group until the transaction ends. Counting
 * a group's slots and giving them away happens under it, so two transactions
 * can never both see the same free slot. It needs no row to exist. The order
 * everywhere is the run's lock, then its group's, then its steps'.
 */
async function lockGroup({ trx, key }: { trx: Tx; key: string }) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
}

/** How many runs of a group hold a slot: admitted and not finished. Call it with the group locked. */
async function slotsInUse({ trx, key }: { trx: Tx; key: string }): Promise<number> {
  const { count } = await trx
    .selectFrom("workflow_runs")
    .select((eb) => eb.fn.countAll<string>().as("count"))
    .where("concurrency_key", "=", key)
    .where("admitted_at", "is not", null)
    .where("finished_at", "is", null)
    .executeTakeFirstOrThrow();
  return Number(count);
}

/**
 * Gives free slots in a group to its waiting runs, oldest first, for as long
 * as there are both. A run given a slot is marked, so a worker runs its code.
 * Call it with the group locked.
 *
 * The one thing that can happen to a waiting run meanwhile is a cancel, which
 * holds the run's lock but not the group's. So giving the slot waits for that
 * cancel, finds the run is no longer waiting, and moves on to the next.
 */
async function admitWaitingRuns({ trx, key }: { trx: Tx; key: string }) {
  for (;;) {
    const next = await trx
      .selectFrom("workflow_runs")
      .select(["id", "concurrency_limit"])
      .where("concurrency_key", "=", key)
      .where("admitted_at", "is", null)
      .where("finished_at", "is", null)
      .orderBy("created_at")
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();
    if (!next) return;
    if ((await slotsInUse({ trx, key })) >= next.concurrency_limit!) return;

    const admitted = await trx
      .updateTable("workflow_runs")
      .set({ admitted_at: sql<Date>`clock_timestamp()` })
      .where("id", "=", next.id)
      .where("finished_at", "is", null)
      .executeTakeFirst();
    if (admitted.numUpdatedRows !== 1n) continue;
    await emit({ trx, runId: next.id, type: "run_admitted" });
    await markForAdvance({ trx, runId: next.id });
  }
}

/**
 * Lets a run that was just created or redriven go ahead. A run in no group is
 * marked at once. A run in a group takes its place in line behind the runs
 * already waiting, and is marked now only if that gets it a slot.
 */
async function markOrWait({ trx, runId, key }: { trx: Tx; runId: string; key: string | null }) {
  if (key === null) return markForAdvance({ trx, runId });

  await lockGroup({ trx, key });
  await admitWaitingRuns({ trx, key });
  const run = await trx
    .selectFrom("workflow_runs")
    .select("admitted_at")
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  if (run.admitted_at === null) await emit({ trx, runId, type: "run_waiting" });
}

/**
 * Reads a run and its steps, or returns null if there is no such run. Both
 * queries run in one REPEATABLE READ transaction, so they see the database as
 * it was at one moment: the steps always belong to the status read with them.
 * It takes no locks.
 */
async function getRun({ runId }: { runId: string }): Promise<Run | null> {
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      const run = await trx
        .selectFrom("workflow_runs as r")
        .innerJoin("workflows as w", "w.id", "r.workflow_id")
        .select([
          "r.id",
          "w.name as workflow",
          "r.workflow_version as version",
          "r.status",
          "r.input",
          "r.output",
          "r.error",
          "r.failure_reason as failureReason",
          "r.created_at as createdAt",
          "r.started_at as startedAt",
          "r.finished_at as finishedAt",
        ])
        .where("r.id", "=", runId)
        .executeTakeFirst();
      if (!run) return null;

      const steps = await trx
        .selectFrom("step_runs")
        .select([
          "name",
          "kind",
          "status",
          "attempt",
          "output",
          "error",
          "failure_reason as failureReason",
          "started_at as startedAt",
          "finished_at as finishedAt",
          "ready_at as readyAt",
        ])
        .where("run_id", "=", runId)
        .orderBy("position")
        .execute();
      return { ...run, steps };
    });
}

/**
 * Creates a run and returns its id. It has no steps yet: they appear as its
 * code asks for them, once the run is marked to be advanced. That is at once,
 * unless it is in a concurrency group with no slot free.
 */
async function startRun(request: {
  definition: WorkflowDefinition;
  input?: unknown;
  idempotencyKey?: string;
  concurrency?: RunConcurrency;
}): Promise<string> {
  return db.transaction().execute((trx) => insertRun({ trx, ...request }));
}

/**
 * The body of startRun, inside the caller's transaction, so a schedule can
 * start its run in the same transaction that moves it to its next tick. With
 * `schedule`, the run also records which schedule and tick started it.
 *
 * The first run of a workflow's version saves that name and version as a row
 * of `workflows`, which every run of it points at.
 */
async function insertRun({
  trx,
  definition,
  input = {},
  idempotencyKey,
  concurrency,
  schedule,
}: {
  trx: Tx;
  definition: WorkflowDefinition;
  input?: unknown;
  idempotencyKey?: string;
  concurrency?: RunConcurrency;
  schedule?: { id: string; name: string; scheduledFor: Date };
}): Promise<string> {
  // Does nothing if the row is there. If another transaction is saving it at
  // this moment, this waits for that one, and the SELECT below then sees its row.
  await trx
    .insertInto("workflows")
    .values({ name: definition.name, version: definition.version })
    .onConflict((oc) => oc.columns(["name", "version"]).doNothing())
    .execute();
  const workflow = await trx
    .selectFrom("workflows")
    .select("id")
    .where("name", "=", definition.name)
    .where("version", "=", definition.version)
    .executeTakeFirstOrThrow();

  const run = await trx
    .insertInto("workflow_runs")
    .values({
      workflow_id: workflow.id,
      workflow_version: definition.version,
      input: JSON.stringify(input),
      idempotency_key: idempotencyKey ?? null,
      concurrency_key: concurrency?.key ?? null,
      concurrency_limit: concurrency?.limit ?? null,
      schedule_id: schedule?.id ?? null,
      scheduled_for: schedule?.scheduledFor ?? null,
    })
    // Handles two identical requests racing: the loser waits, then does nothing.
    .onConflict((oc) => oc.column("idempotency_key").doNothing())
    .returning("id")
    .executeTakeFirst();

  if (!run) {
    // Only a repeated key can conflict, so idempotencyKey is always set here.
    const existing = await trx
      .selectFrom("workflow_runs")
      .select("id")
      .where("idempotency_key", "=", idempotencyKey!)
      .executeTakeFirstOrThrow();
    return existing.id;
  }

  await emit({
    trx,
    runId: run.id,
    type: "run_queued",
    detail: schedule && { schedule: schedule.name, scheduledFor: schedule.scheduledFor },
  });
  await markOrWait({ trx, runId: run.id, key: concurrency?.key ?? null });
  return run.id;
}

/**
 * How one saved row looks to the workflow's code. Undefined for a row the code
 * is told nothing about: one that was skipped.
 */
function toSaved(row: {
  kind: StepKind;
  status: StepRunStatus;
  output: unknown;
  error: string | null;
  failure_reason: FailureReason | null;
}): SavedStep | undefined {
  if (row.kind === "sleep") {
    if (row.status === "sleeping") return { status: "sleeping" };
    if (row.status === "succeeded") return { status: "slept" };
    return undefined;
  }
  if (row.kind === "wait") {
    if (row.status === "waiting") return { status: "waiting" };
    if (row.status === "timed_out") return { status: "timed_out" };
    if (row.status === "succeeded") return { status: "received", payload: row.output };
    return undefined;
  }
  if (row.status === "succeeded") return { status: "succeeded", output: row.output };
  if (row.status === "failed") {
    return { status: "failed", reason: row.failure_reason!, error: row.error ?? "" };
  }
  // The code can't tell a step that is waiting for a worker from one a worker is running.
  if (row.status === "ready" || row.status === "running") return { status: "open" };
  return undefined;
}

/**
 * What a run has saved about its steps, sleeps and waits, by name, as its
 * workflow's code is handed it, and the position of the last thing it asked
 * for (-1 if it has asked for nothing).
 */
async function savedSteps({ trx, runId }: { trx: Tx; runId: string }) {
  const rows = await trx
    .selectFrom("step_runs")
    .select(["name", "kind", "status", "output", "error", "failure_reason", "position"])
    .where("run_id", "=", runId)
    .orderBy("position")
    .execute();
  const saved: Record<string, SavedStep> = {};
  for (const row of rows) {
    const step = toSaved(row);
    if (step) saved[row.name] = step;
  }
  return { saved, lastPosition: rows.at(-1)?.position ?? -1 };
}

/**
 * Gives a ready step to this worker: marks it running as the next attempt,
 * with a lease, and gathers what the worker needs to find the step's code and
 * run it.
 */
async function takeStep({
  trx,
  stepRunId,
  workerId,
  defaults,
}: {
  trx: Tx;
  stepRunId: string;
  workerId: string;
  defaults: StepDefaults;
}): Promise<Claim> {
  const step = await trx
    .updateTable("step_runs")
    .set((eb) => ({
      status: "running",
      attempt: eb("attempt", "+", 1),
      worker_id: workerId,
      started_at: sql<Date>`now()`,
      // The step's own lease, from where the workflow asked for it, or the default.
      lease_expires_at: sql<Date>`now() + (coalesce(lease_ms, ${defaults.leaseMs}::int) * interval '1 millisecond')`,
    }))
    .where("id", "=", stepRunId)
    .returning(["id", "run_id", "name", "attempt", "lease_ms", "timeout_ms"])
    .executeTakeFirstOrThrow();

  await emit({
    trx,
    runId: step.run_id,
    type: "step_claimed",
    stepName: step.name,
    attempt: step.attempt,
    workerId,
  });

  const run = await trx
    .selectFrom("workflow_runs as r")
    .innerJoin("workflows as w", "w.id", "r.workflow_id")
    .select(["w.name as workflow", "r.input"])
    .where("r.id", "=", step.run_id)
    .executeTakeFirstOrThrow();
  const { saved } = await savedSteps({ trx, runId: step.run_id });

  return {
    stepRunId: step.id,
    stepName: step.name,
    attempt: step.attempt,
    leaseMs: step.lease_ms ?? defaults.leaseMs,
    timeoutMs: step.timeout_ms ?? defaults.timeoutMs,
    workerId,
    runId: step.run_id,
    workflow: run.workflow,
    input: run.input,
    saved,
  };
}

/**
 * Atomically claims a ready step, or returns null if there is none. `sticky`
 * picks like `fair` here; its difference is in completeStep.
 *
 * SKIP LOCKED gives each competing worker a different row, with no waiting.
 * The row lock only lasts for this transaction, not while the step runs. What
 * the worker holds while it runs is the lease.
 */
async function claimStep({
  workerId,
  workflows,
  order,
  defaults,
}: {
  workerId: string;
  workflows: WorkflowDefinition[];
  order: ClaimOrder;
  defaults: StepDefaults;
}): Promise<Claim | null> {
  if (workflows.length === 0) return null;

  return db.transaction().execute(async (trx) => {
    let query = trx
      .selectFrom("step_runs as sr")
      .innerJoin("workflow_runs as r", "r.id", "sr.run_id")
      .innerJoin("workflows as w", "w.id", "r.workflow_id")
      .select("sr.id")
      .where("sr.status", "=", "ready")
      // A step waiting to retry is ready, but not until its backoff is over.
      .where("sr.ready_at", "<=", sql<Date>`now()`)
      // A worker never runs a step of a run started on code it doesn't have.
      .where(versionIn(workflows));
    if (order === "oldest-run-first") query = query.orderBy("r.created_at").orderBy("r.id");
    const next = await query
      .orderBy("sr.ready_at")
      .orderBy("sr.id")
      .limit(1)
      // Locks only the step, so workers on the same run don't block each other.
      .forUpdate("sr")
      .skipLocked()
      .executeTakeFirst();
    if (!next) return null;

    return takeStep({ trx, stepRunId: next.id, workerId, defaults });
  });
}

/** Finishes a step, but only if this worker's attempt still owns it. See ownedBy. */
async function finishOwnedStep({
  trx,
  claim,
  status,
  output,
  error,
  failureReason,
}: {
  trx: Tx;
  claim: Claim;
  status: "succeeded" | "failed";
  output?: unknown;
  error?: string;
  failureReason?: FailureReason;
}): Promise<boolean> {
  const result = await trx
    .updateTable("step_runs")
    .set({
      status,
      output: output === undefined ? null : JSON.stringify(output),
      error: error ?? null,
      failure_reason: failureReason ?? null,
      finished_at: sql<Date>`now()`,
      lease_expires_at: null,
    })
    .where(ownedBy(claim))
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/**
 * Locks a run's row until the transaction ends. Every change to a run's steps
 * takes this lock first, and so does every advance, so two steps of one run
 * finishing at the same moment take turns, and the second one's advance sees
 * the first as finished. The order everywhere is the run's lock, then its
 * steps' locks.
 *
 * FOR NO KEY UPDATE, not FOR UPDATE. The one thing that takes a step's lock
 * before its run's is a claim, which then writes an event, and an event row
 * points at its run: Postgres takes a FOR KEY SHARE lock on the run for that.
 * FOR UPDATE would make the claim wait for whoever holds the run, while a run
 * that is finishing waits for the step the claim holds. FOR NO KEY UPDATE
 * still makes every holder of this lock take turns, and lets rows that merely
 * point at the run through.
 */
async function lockRun({ trx, runId }: { trx: Tx; runId: string }) {
  await trx
    .selectFrom("workflow_runs")
    .select("id")
    .where("id", "=", runId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
}

/**
 * Stops every step of a run that hasn't finished, because the run has. A step
 * that hadn't started is skipped. One that was running fails with the reason
 * `cancelled` and `error` as its message: it is no longer `running`, so its
 * worker's next heartbeat fails and its result is refused when it comes. Call
 * it with the run locked.
 *
 * One statement, deciding per row. A claim locks its step without the run's
 * lock, so a step can go from ready to running while this waits for it; the
 * row is then read again, and treated as the running step it now is.
 */
async function stopUnfinishedSteps({
  trx,
  runId,
  error,
}: {
  trx: Tx;
  runId: string;
  error: string;
}) {
  const steps = await trx
    .updateTable("step_runs")
    .set({
      status: sql`CASE WHEN status = 'running' THEN 'failed' ELSE 'skipped' END::ratchet.step_run_status`,
      failure_reason: sql`CASE WHEN status = 'running' THEN 'cancelled' END::ratchet.failure_reason`,
      error: sql`CASE WHEN status = 'running' THEN ${error} ELSE error END`,
      finished_at: sql<Date>`now()`,
      lease_expires_at: null,
    })
    .where("run_id", "=", runId)
    .where("status", "in", ["ready", "running", "sleeping", "waiting"])
    .returning(["name", "kind", "position", "status", "attempt", "worker_id"])
    .execute();
  steps.sort(byPosition);
  for (const step of steps) {
    if (step.status === "skipped") {
      await emit({ trx, runId, type: `${step.kind}_skipped`, stepName: step.name });
    } else {
      await emit({
        trx,
        runId,
        type: "step_failed",
        stepName: step.name,
        attempt: step.attempt,
        workerId: step.worker_id ?? undefined,
        detail: { error, failureReason: "cancelled" },
      });
    }
  }
  return { stoppedRunning: steps.some((step) => step.status === "failed") };
}

/**
 * Ends every sleep and wait of a run that is over, before its code runs. This
 * is the only thing that ends one, and what it saves never changes again. Call
 * it with the run locked.
 *
 * - A sleep whose time has passed becomes `succeeded`.
 * - A wait with a signal of its name saved takes the oldest: the signal's row
 *   is deleted and its payload becomes the wait's output.
 * - A wait still waiting whose time limit has passed becomes `timed_out`.
 *
 * Signals come before time limits, so a signal that got here before the wait
 * was ended is never lost to a time limit that passed meanwhile.
 */
async function endSleepsAndWaits({ trx, runId }: { trx: Tx; runId: string }) {
  const slept = await trx
    .updateTable("step_runs")
    .set({ status: "succeeded", finished_at: sql<Date>`now()` })
    .where("run_id", "=", runId)
    .where("status", "=", "sleeping")
    .where("ready_at", "<=", sql<Date>`now()`)
    .returning(["name", "position"])
    .execute();
  slept.sort(byPosition);
  for (const sleep of slept) {
    await emit({ trx, runId, type: "sleep_finished", stepName: sleep.name });
  }

  const waiting = await trx
    .selectFrom("step_runs")
    .select(["id", "name"])
    .where("run_id", "=", runId)
    .where("status", "=", "waiting")
    .orderBy("position")
    .execute();
  for (const wait of waiting) {
    const signal = await trx
      .deleteFrom("signals")
      .where("id", "=", (eb) =>
        eb
          .selectFrom("signals")
          .select("id")
          .where("run_id", "=", runId)
          .where("name", "=", wait.name)
          .orderBy("id")
          .limit(1),
      )
      .returning("payload")
      .executeTakeFirst();
    if (!signal) continue;
    await trx
      .updateTable("step_runs")
      .set({
        status: "succeeded",
        output: JSON.stringify(signal.payload),
        finished_at: sql<Date>`now()`,
      })
      .where("id", "=", wait.id)
      .execute();
    await emit({ trx, runId, type: "wait_finished", stepName: wait.name });
  }

  const timedOut = await trx
    .updateTable("step_runs")
    .set({ status: "timed_out", finished_at: sql<Date>`now()` })
    .where("run_id", "=", runId)
    .where("status", "=", "waiting")
    .where("ready_at", "<=", sql<Date>`now()`)
    .returning(["name", "position"])
    .execute();
  timedOut.sort(byPosition);
  for (const wait of timedOut) {
    await emit({ trx, runId, type: "wait_timed_out", stepName: wait.name });
  }
}

/**
 * Lets the waiting runs of a group take the slot a run has just given up, if
 * the run was in a group. Call it with the run locked.
 */
async function giveUpSlot({ trx, key }: { trx: Tx; key: string | null }) {
  if (key === null) return;
  await lockGroup({ trx, key });
  await admitWaitingRuns({ trx, key });
}

/** A step an advance has just made ready, which a worker can claim. */
interface ReadiedStep {
  id: string;
  name: string;
}

/**
 * Saves what a run's code asked for and the run doesn't have yet, in the order
 * it asked, after `lastPosition`. Returns the steps, which are now ready to be
 * claimed. Call it with the run locked.
 *
 * A step is saved ready, with the settings it was asked for with. A sleep is
 * saved with the moment it is over, and a wait with the moment it gives up.
 * Neither has anything to claim. Each saves a message held back until its
 * moment, when there is a run to advance.
 */
async function saveAsked({
  trx,
  runId,
  asked,
  lastPosition,
}: {
  trx: Tx;
  runId: string;
  asked: Asked[];
  lastPosition: number;
}): Promise<ReadiedStep[]> {
  const readied: ReadiedStep[] = [];
  let position = lastPosition;
  for (const ask of asked) {
    position++;
    const { name } = ask;

    if (ask.kind === "step") {
      const { options } = ask;
      const step = await trx
        .insertInto("step_runs")
        .values({
          run_id: runId,
          name,
          position,
          lease_ms: options.leaseMs ?? null,
          max_attempts: options.maxAttempts ?? null,
          backoff_ms: options.backoffMs ?? null,
          timeout_ms: options.timeoutMs ?? null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await emit({ trx, runId, type: "step_ready", stepName: name });
      readied.push({ id: step.id, name });
      continue;
    }

    // How long until the sleep is over, or the wait gives up.
    const ms = ask.kind === "sleep" ? ask.ms : ask.timeoutMs;
    await trx
      .insertInto("step_runs")
      .values({
        run_id: runId,
        name,
        kind: ask.kind,
        position,
        status: ask.kind === "sleep" ? "sleeping" : "waiting",
        ready_at: fromNow(ms),
      })
      .execute();
    await emit({
      trx,
      runId,
      type: `${ask.kind}_started`,
      stepName: name,
      detail: ask.kind === "sleep" ? { ms } : { timeoutMs: ms },
    });
    await announceWork({ trx, inMs: ms });
  }
  return readied;
}

/**
 * Marks a run whose code is waiting for when it next needs advancing without
 * a step finishing, if it does. Call it with the run locked.
 *
 * - A signal sent before its wait was asked for is already saved, and the code
 *   has to run once more to be handed it: the run is marked for now.
 * - Otherwise the run is marked for the moment the first of its sleeps is
 *   over or its waits gives up. With neither, it isn't marked at all.
 *
 * Whatever its steps do meanwhile doesn't change that: a step that finishes
 * advances the run itself.
 */
async function markForNextWake({ trx, runId }: { trx: Tx; runId: string }) {
  const earlySignal = await trx
    .selectFrom("step_runs as sr")
    .innerJoin("signals as s", (join) =>
      join.onRef("s.run_id", "=", "sr.run_id").onRef("s.name", "=", "sr.name"),
    )
    .select("sr.id")
    .where("sr.run_id", "=", runId)
    .where("sr.status", "=", "waiting")
    .limit(1)
    .executeTakeFirst();
  if (earlySignal) return markForAdvance({ trx, runId });

  await trx
    .updateTable("workflow_runs")
    .set((eb) => ({
      advance_at: eb
        .selectFrom("step_runs")
        .select((sb) => sb.fn.min("ready_at").as("first"))
        .where("run_id", "=", runId)
        .where("status", "in", ["sleeping", "waiting"]),
    }))
    .where("id", "=", runId)
    .execute();
}

/**
 * Ends a run whose code returned or failed: stops every step that hasn't
 * finished, saves the run as succeeded with its output or failed with its
 * reason, and hands its group's slot on. Call it with the run locked.
 */
async function finishRun({
  trx,
  runId,
  decision,
  concurrencyKey,
}: {
  trx: Tx;
  runId: string;
  decision: Exclude<Decision, { kind: "parked" }>;
  concurrencyKey: string | null;
}) {
  await stopUnfinishedSteps({ trx, runId, error: "Its run finished without it" });
  if (decision.kind === "completed") {
    await trx
      .updateTable("workflow_runs")
      .set({
        status: "succeeded",
        // undefined, what a function with no return gives, can't be saved as JSON.
        output: JSON.stringify(decision.output ?? null),
        finished_at: sql<Date>`now()`,
      })
      .where("id", "=", runId)
      .execute();
    await emit({ trx, runId, type: "run_succeeded" });
  } else {
    await trx
      .updateTable("workflow_runs")
      .set({
        status: "failed",
        error: decision.error,
        failure_reason: decision.reason,
        finished_at: sql<Date>`now()`,
      })
      .where("id", "=", runId)
      .execute();
    await emit({
      trx,
      runId,
      type: "run_failed",
      detail: { step: decision.step, error: decision.error, failureReason: decision.reason },
    });
  }
  await giveUpSlot({ trx, key: concurrencyKey });
}

/**
 * Advances a run: hands everything it has saved to its workflow's code, and
 * acts on what the code does. Returns the steps it made claimable, in the order
 * the code asked for them. Call it with the run locked.
 *
 * 1. The run's sleeps and waits that are over are ended: see endSleepsAndWaits.
 * 2. The code is run against what the run has saved.
 * 3. If the code is waiting for steps, sleeps or signals, what it asked for is
 *    saved (see saveAsked) and the run is marked for when it next needs
 *    advancing (see markForNextWake).
 * 4. If the code returned, threw, or broke a rule replaying depends on, the
 *    run finishes: see finishRun. A run lasts exactly as long as its code.
 *
 * A run that has already finished is left alone.
 */
async function applyAdvance({
  trx,
  runId,
  advance,
}: {
  trx: Tx;
  runId: string;
  advance: AdvanceRun;
}): Promise<ReadiedStep[]> {
  const run = await trx
    .selectFrom("workflow_runs as r")
    .innerJoin("workflows as w", "w.id", "r.workflow_id")
    .select(["r.status", "r.input", "r.finished_at", "r.concurrency_key", "w.name as workflow"])
    .where("r.id", "=", runId)
    .executeTakeFirstOrThrow();
  if (run.finished_at !== null) return [];

  await endSleepsAndWaits({ trx, runId });
  const { saved, lastPosition } = await savedSteps({ trx, runId });
  const decision = await advance({ workflow: run.workflow, runId, input: run.input, steps: saved });

  await trx
    .updateTable("workflow_runs")
    .set({
      advance_at: null,
      // A run starts the first time its code runs, and again after a redrive.
      ...(run.status === "queued"
        ? { status: "running", started_at: sql<Date>`coalesce(started_at, now())` }
        : {}),
    })
    .where("id", "=", runId)
    .execute();
  if (run.status === "queued") await emit({ trx, runId, type: "run_started" });

  if (decision.kind !== "parked") {
    await finishRun({ trx, runId, decision, concurrencyKey: run.concurrency_key });
    return [];
  }
  const readied = await saveAsked({ trx, runId, asked: decision.requested, lastPosition });
  await markForNextWake({ trx, runId });
  return readied;
}

/**
 * Advances one run that is marked for now or earlier and is of a version in
 * `workflows`, and returns whether there was such a run. A run marked for
 * later is sleeping, or waiting for a signal, and is left until then.
 *
 * The run is locked as it is picked, and one that another transaction holds is
 * passed over, so workers spread over the marked runs instead of queueing for
 * one. Whoever holds a run may not be advancing it, though: a retry being
 * scheduled or a lease being swept holds it too. So if every marked run is
 * held, this waits for one of them, and then advances it if it is still marked.
 * It returns true either way, since there was work, and the caller looks again.
 */
async function advanceRun({
  workflows,
  advance,
}: {
  workflows: WorkflowDefinition[];
  advance: AdvanceRun;
}): Promise<boolean> {
  if (workflows.length === 0) return false;

  return db.transaction().execute(async (trx) => {
    const marked = () =>
      trx
        .selectFrom("workflow_runs as r")
        .innerJoin("workflows as w", "w.id", "r.workflow_id")
        .select("r.id")
        // A run marked for later isn't due until then.
        .where("r.advance_at", "<=", sql<Date>`now()`)
        .where(versionIn(workflows))
        .orderBy("r.advance_at")
        .orderBy("r.id")
        .limit(1);
    let next = await marked().forNoKeyUpdate("r").skipLocked().executeTakeFirst();
    if (!next) {
      const held = await marked().executeTakeFirst();
      if (!held) return false;
      // Waits for the holder. Postgres then checks advance_at again, and finds
      // no row if the holder advanced the run itself.
      next = await trx
        .selectFrom("workflow_runs as r")
        .select("r.id")
        .where("r.id", "=", held.id)
        .where("r.advance_at", "<=", sql<Date>`now()`)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!next) return true;
    }

    const readied = await applyAdvance({ trx, runId: next.id, advance });
    if (readied.length > 0) await announceWork({ trx });
    return true;
  });
}

/**
 * Records a step's success, then advances its run in the same transaction, so
 * what comes next is decided from a state that includes this result. With
 * claimNext, the first step the advance makes claimable goes straight to the
 * same worker.
 */
async function completeStep({
  claim,
  output,
  claimNext,
  defaults,
  advance,
}: {
  claim: Claim;
  output: unknown;
  claimNext: boolean;
  defaults: StepDefaults;
  advance: AdvanceRun;
}): Promise<{ completed: boolean; next: Claim | null }> {
  return db.transaction().execute(async (trx) => {
    await lockRun({ trx, runId: claim.runId });
    if (!(await finishOwnedStep({ trx, claim, status: "succeeded", output }))) {
      return { completed: false, next: null };
    }
    await emit({
      trx,
      runId: claim.runId,
      type: "step_succeeded",
      stepName: claim.stepName,
      attempt: claim.attempt,
      workerId: claim.workerId,
    });

    // Under the run's lock: if another step of this run finishes at the same
    // moment, one of the two advances second and sees both results.
    const readied = await applyAdvance({ trx, runId: claim.runId, advance });
    // With claimNext this worker takes the first step itself, still inside
    // this transaction, so no other worker ever sees it ready.
    const [mine, ...others] = claimNext ? readied : [undefined, ...readied];
    if (others.length > 0) await announceWork({ trx });
    if (!mine) return { completed: true, next: null };
    return {
      completed: true,
      next: await takeStep({ trx, stepRunId: mine.id, workerId: claim.workerId, defaults }),
    };
  });
}

/**
 * A step's own retry settings, from where the workflow asked for it, or the
 * defaults. Undefined if the step is gone, because its run was redriven.
 */
async function retryPolicy({
  trx,
  stepRunId,
  defaults,
}: {
  trx: Tx;
  stepRunId: string;
  defaults: StepDefaults;
}) {
  const step = await trx
    .selectFrom("step_runs")
    .select(["max_attempts", "backoff_ms"])
    .where("id", "=", stepRunId)
    .executeTakeFirst();
  if (!step) return undefined;
  return {
    maxAttempts: step.max_attempts ?? defaults.maxAttempts,
    backoffMs: step.backoff_ms ?? defaults.backoffMs,
  };
}

/**
 * Records a step's failure. A failure that isn't final, with attempts left,
 * makes the step ready again once its backoff has passed. Anything else fails
 * the step for good and advances the run in the same transaction: its code is
 * handed the failure, and either catches it or fails the run. Returns recorded:
 * false if this worker no longer owns the step.
 */
async function failStep({
  claim,
  error,
  final,
  defaults,
  advance,
}: {
  claim: Claim;
  error: string;
  final: FinalFailure | null;
  defaults: StepDefaults;
  advance: AdvanceRun;
}): Promise<{ recorded: boolean; retryInMs: number | null; failureReason: FailureReason | null }> {
  return db.transaction().execute(async (trx) => {
    await lockRun({ trx, runId: claim.runId });
    const policy = await retryPolicy({ trx, stepRunId: claim.stepRunId, defaults });
    if (!policy) return { recorded: false, retryInMs: null, failureReason: null };

    if (!final && claim.attempt < policy.maxAttempts) {
      const retryInMs = retryDelayMs({
        attempt: claim.attempt,
        backoffMs: policy.backoffMs,
        maxBackoffMs: defaults.maxBackoffMs,
      });
      const result = await trx
        .updateTable("step_runs")
        .set({
          status: "ready",
          ready_at: fromNow(retryInMs),
          error,
          worker_id: null,
          started_at: null,
          lease_expires_at: null,
        })
        .where(ownedBy(claim))
        .executeTakeFirst();
      if (result.numUpdatedRows !== 1n) {
        return { recorded: false, retryInMs: null, failureReason: null };
      }
      await emit({
        trx,
        runId: claim.runId,
        type: "step_retry_scheduled",
        stepName: claim.stepName,
        attempt: claim.attempt,
        workerId: claim.workerId,
        detail: { error, retryInMs },
      });
      await announceWork({ trx, inMs: retryInMs });
      return { recorded: true, retryInMs, failureReason: null };
    }

    const failureReason = final ?? "attempts_exhausted";
    if (!(await finishOwnedStep({ trx, claim, status: "failed", error, failureReason }))) {
      return { recorded: false, retryInMs: null, failureReason: null };
    }
    await emit({
      trx,
      runId: claim.runId,
      type: "step_failed",
      stepName: claim.stepName,
      attempt: claim.attempt,
      workerId: claim.workerId,
      detail: { error, failureReason },
    });
    // The run's code may catch the failure and ask for other steps.
    const readied = await applyAdvance({ trx, runId: claim.runId, advance });
    if (readied.length > 0) await announceWork({ trx });
    return { recorded: true, retryInMs: null, failureReason };
  });
}

/** Renews a claim's lease, but only if this worker's attempt still owns the step. */
async function extendLease(claim: Claim): Promise<boolean> {
  const result = await db
    .updateTable("step_runs")
    .set({ lease_expires_at: fromNow(claim.leaseMs) })
    .where(ownedBy(claim))
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/**
 * Takes one running step whose lease looked expired away from its worker, in a
 * transaction of its own that locks the run before the step, like every other
 * change. Returns false, changing nothing, if the lease is no longer expired:
 * its worker finished or renewed it since, or another orchestrator swept it.
 *
 * The step becomes ready again, or fails for good with `lost_worker` if it has
 * no attempts left. Its attempt stays as it is, so the next claim bumps it and
 * the old worker's late result no longer matches.
 */
async function sweepStep({
  stepRunId,
  runId,
  defaults,
}: {
  stepRunId: string;
  runId: string;
  defaults: StepDefaults;
}): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await lockRun({ trx, runId });
    const step = await trx
      .selectFrom("step_runs")
      .select(["name", "attempt", "worker_id"])
      .where("id", "=", stepRunId)
      .where("status", "=", "running")
      .where("lease_expires_at", "<", sql<Date>`now()`)
      .forUpdate()
      .executeTakeFirst();
    if (!step) return false;

    const lostBy = {
      stepName: step.name,
      attempt: step.attempt,
      workerId: step.worker_id ?? undefined,
    };
    await emit({ trx, runId, type: "step_lease_expired", ...lostBy });

    // The step is locked, so it exists.
    const { maxAttempts } = (await retryPolicy({ trx, stepRunId, defaults }))!;
    if (step.attempt < maxAttempts) {
      await trx
        .updateTable("step_runs")
        .set({
          status: "ready",
          ready_at: sql<Date>`now()`,
          worker_id: null,
          started_at: null,
          lease_expires_at: null,
        })
        .where("id", "=", stepRunId)
        .execute();
      await emit({ trx, runId, type: "step_ready", stepName: step.name });
      await announceWork({ trx });
      return true;
    }

    // A step that keeps losing its worker (crashing it, say) stops here.
    const error = `Lost its worker on attempt ${step.attempt} of ${maxAttempts}`;
    await trx
      .updateTable("step_runs")
      .set({
        status: "failed",
        error,
        failure_reason: "lost_worker",
        finished_at: sql<Date>`now()`,
        lease_expires_at: null,
      })
      .where("id", "=", stepRunId)
      .execute();
    await emit({
      trx,
      runId,
      type: "step_failed",
      ...lostBy,
      detail: { error, failureReason: "lost_worker" },
    });
    // The run's code has to be told, and this process may not have it.
    await markForAdvance({ trx, runId });
    return true;
  });
}

/** The most expired leases one sweepExpiredLeases call handles. The rest wait for the next call. */
const MAX_SWEEPS_PER_CALL = 100;

/**
 * Makes running steps whose lease has expired ready again, or fails them for
 * good if they have no attempts left and marks their run to be advanced.
 * Returns how many it handled.
 *
 * Expired steps are found without locking, then handled one by one: see
 * sweepStep. Several orchestrators can sweep at once: whoever comes second
 * finds the step no longer expired and leaves it.
 */
async function sweepExpiredLeases({ defaults }: { defaults: StepDefaults }): Promise<number> {
  const expired = await db
    .selectFrom("step_runs")
    .select(["id", "run_id"])
    .where("status", "=", "running")
    .where("lease_expires_at", "<", sql<Date>`now()`)
    .limit(MAX_SWEEPS_PER_CALL)
    .execute();

  let swept = 0;
  for (const step of expired) {
    if (await sweepStep({ stepRunId: step.id, runId: step.run_id, defaults })) swept++;
  }
  return swept;
}

/**
 * Resumes a run that was cancelled or failed for a redrivable reason, and
 * returns whether it did. Steps that succeeded keep their outputs and never run again. Every
 * other step is deleted, and the run is queued and marked: when its code runs
 * again it gets the saved outputs back, reaches the point where it stopped, and
 * asks for the missing steps afresh, exactly as on a first run.
 *
 * A run in a concurrency group gave up its slot when it finished. It goes back
 * in line as a newly started run would, and waits if the group is full.
 *
 * Deleting is safe against a worker still holding one of those steps. Its
 * claim names the row, and the row is gone, so its heartbeat fails and its
 * result is refused. What happened before stays in the run's events.
 */
async function redriveRun({ runId }: { runId: string }): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    // Lock and read in one query: lockRun throws when the row is missing.
    const run = await trx
      .selectFrom("workflow_runs")
      .select(["status", "failure_reason", "concurrency_key"])
      .where("id", "=", runId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!run || !canRedrive(run.status, run.failure_reason)) return false;

    await trx
      .deleteFrom("step_runs")
      .where("run_id", "=", runId)
      .where("status", "!=", "succeeded")
      .execute();
    await trx
      .updateTable("workflow_runs")
      .set({
        status: "queued",
        error: null,
        failure_reason: null,
        finished_at: null,
        admitted_at: null,
      })
      .where("id", "=", runId)
      .execute();
    await emit({ trx, runId, type: "run_redriven" });
    await markOrWait({ trx, runId, key: run.concurrency_key });
    return true;
  });
}

/**
 * Stops a run that hasn't finished, and returns whether it did. The run is
 * `cancelled` at once and unmarked, so its workflow's code is never run again.
 * Its steps are stopped as when a run finishes by itself, and the result of
 * one a worker is still running is refused. That worker is sent a
 * `run_cancelled` message, so it finds out without waiting for its next
 * heartbeat.
 *
 * Only a run that held a slot in its group hands one on. A run cancelled while
 * it waited for a slot frees nothing, and must not take the group's lock: a
 * transaction giving out slots holds that lock while it waits for this run's.
 */
async function cancelRun({ runId }: { runId: string }): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    // Lock and read in one query: lockRun throws when the row is missing.
    const run = await trx
      .selectFrom("workflow_runs")
      .select(["finished_at", "concurrency_key", "admitted_at"])
      .where("id", "=", runId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!run || run.finished_at !== null) return false;

    const { stoppedRunning } = await stopUnfinishedSteps({
      trx,
      runId,
      error: "Its run was cancelled",
    });
    // Only a worker running one of its steps has anything to stop.
    if (stoppedRunning) await announceCancel({ trx, runId });
    await trx
      .updateTable("workflow_runs")
      .set({ status: "cancelled", finished_at: sql<Date>`now()`, advance_at: null })
      .where("id", "=", runId)
      .execute();
    await emit({ trx, runId, type: "run_cancelled" });
    if (run.admitted_at !== null) await giveUpSlot({ trx, key: run.concurrency_key });
    return true;
  });
}

/**
 * Saves a signal for a run that hasn't finished, and returns whether it did.
 * The signal isn't handed to a wait here: the run's next advance does that. If
 * a wait of this name is waiting, the run is marked to be advanced now. If
 * none is, the signal stays saved until the run's code asks for it.
 *
 * Under the run's lock, so it takes turns with an advance: the wait is either
 * saved already, and found here, or saved afterwards, by an advance that finds
 * the signal.
 */
async function sendSignal({
  runId,
  name,
  payload,
}: {
  runId: string;
  name: string;
  payload: unknown;
}): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    // Lock and read in one query: lockRun throws when the row is missing.
    const run = await trx
      .selectFrom("workflow_runs")
      .select("finished_at")
      .where("id", "=", runId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!run || run.finished_at !== null) return false;

    await trx
      .insertInto("signals")
      // undefined, what a signal sent with no payload has, can't be saved as JSON.
      .values({ run_id: runId, name, payload: JSON.stringify(payload ?? null) })
      .execute();
    await emit({ trx, runId, type: "signal_received", detail: { signal: name } });

    const waiting = await trx
      .selectFrom("step_runs")
      .select("id")
      .where("run_id", "=", runId)
      .where("name", "=", name)
      .where("status", "=", "waiting")
      .executeTakeFirst();
    if (waiting) await markForAdvance({ trx, runId });
    return true;
  });
}

/** The most runs one deleteFinishedRuns call deletes, so one call never holds many rows for long. */
const MAX_DELETES_PER_CALL = 1000;

/**
 * Deletes the runs of the given workflows that finished more than
 * `retentionMs` ago, the ones finished longest first, and returns how many.
 * Their steps, events and signals go with them, by the tables' ON DELETE
 * CASCADE.
 *
 * One statement. It locks the runs it is about to delete and skips any that
 * are locked, such as one being redriven at that moment: a redrive clears
 * finished_at, so that run is not found again.
 */
async function deleteFinishedRuns({
  workflows,
  retentionMs,
}: {
  workflows: WorkflowDefinition[];
  retentionMs: number;
}): Promise<number> {
  if (workflows.length === 0) return 0;

  const deleted = await db
    .deleteFrom("workflow_runs")
    .where(
      "id",
      "in",
      db
        .selectFrom("workflow_runs")
        .select("id")
        // Not a join, so that only the runs are locked.
        .where(
          "workflow_id",
          "in",
          db.selectFrom("workflows").select("id").where("name", "in", namesOf(workflows)),
        )
        .where("finished_at", "<", fromNow(-retentionMs))
        .orderBy("finished_at")
        .limit(MAX_DELETES_PER_CALL)
        .forUpdate()
        .skipLocked(),
    )
    .executeTakeFirst();
  return Number(deleted.numDeletedRows);
}

/**
 * The database's clock right now, not as of the transaction's start, which can
 * be earlier than a row lock was won. Schedules are timed by it, never by the
 * process's.
 */
async function databaseNow(trx: Tx): Promise<Date> {
  const { rows } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(trx);
  return rows[0].now;
}

/** Reads the schedules of the given workflows, ordered by workflow and then name. */
async function listSchedules({
  workflows,
}: {
  workflows: WorkflowDefinition[];
}): Promise<Schedule[]> {
  if (workflows.length === 0) return [];
  return db
    .selectFrom("schedules")
    .select([
      "workflow",
      "name",
      "cron",
      "input",
      "next_fire_at as nextFireAt",
      "last_fired_at as lastFiredAt",
      "paused_at as pausedAt",
      "last_error as lastError",
      "created_at as createdAt",
    ])
    .where("workflow", "in", namesOf(workflows))
    .orderBy("workflow")
    .orderBy("name")
    .execute();
}

/** Throws unless `at` is after `now`: a moment that has passed can't be scheduled. */
function assertAfterNow({ at, now }: { at: Date; now: Date }) {
  if (at <= now) {
    throw new InvalidScheduleError(`A schedule's \`at\` (${at.toISOString()}) isn't in the future`);
  }
}

/**
 * Saves a schedule, or returns false if the workflow already has one with this
 * name. One transaction, so the database's now, which the first tick or the
 * check of `at` is counted from, is the same one the row is created at.
 */
async function createSchedule({
  workflow,
  name,
  cron,
  at,
  input,
}: ScheduleName & { cron?: string; at?: Date; input: unknown }): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const now = await databaseNow(trx);
    if (at !== undefined) assertAfterNow({ at, now });
    const created = await trx
      .insertInto("schedules")
      .values({
        workflow,
        name,
        cron: cron ?? null,
        input: JSON.stringify(input),
        next_fire_at: cron !== undefined ? nextFireAfter({ cron, after: now }) : at!,
      })
      .onConflict((oc) => oc.columns(["workflow", "name"]).doNothing())
      .returning("id")
      .executeTakeFirst();
    return created !== undefined;
  });
}

/**
 * Changes a schedule, or returns false if it doesn't exist or is a one-time
 * schedule that has fired. Locks the schedule's row first, so an edit and a
 * firing take turns, and the cron it compares with is the one that is saved.
 * It locks only the schedule's row, nothing else.
 */
async function updateSchedule({
  workflow,
  name,
  cron,
  at,
  input,
}: ScheduleName & { cron?: string; at?: Date; input?: unknown }): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom("schedules")
      .select(["id", "cron", "next_fire_at"])
      .where("workflow", "=", workflow)
      .where("name", "=", name)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return false;

    if (cron !== undefined && row.cron === null) {
      throw new InvalidScheduleError(
        `Schedule ${workflow}/${name} fires once, so it has no cron to change`,
      );
    }
    if (at !== undefined && row.cron !== null) {
      throw new InvalidScheduleError(
        `Schedule ${workflow}/${name} repeats, so it has no \`at\` to change`,
      );
    }
    if (at !== undefined && row.next_fire_at === null) return false;

    const now = await databaseNow(trx);
    if (at !== undefined) assertAfterNow({ at, now });
    const changes = {
      ...(cron !== undefined && cron !== row.cron
        ? { cron, next_fire_at: nextFireAfter({ cron, after: now }) }
        : {}),
      ...(at !== undefined ? { next_fire_at: at } : {}),
      // The engine has checked the new input, so an error about the old one is out of date.
      ...(input !== undefined ? { input: JSON.stringify(input), last_error: null } : {}),
    };
    // Giving the cron it already has changes nothing, and an UPDATE needs something to set.
    if (Object.keys(changes).length > 0) {
      await trx.updateTable("schedules").set(changes).where("id", "=", row.id).execute();
    }
    return true;
  });
}

/**
 * Removes a schedule, or returns false if it doesn't exist. Only the
 * schedule's row changes: its runs stay and keep its id as their schedule_id.
 */
async function deleteSchedule({ workflow, name }: ScheduleName): Promise<boolean> {
  const deleted = await db
    .deleteFrom("schedules")
    .where("workflow", "=", workflow)
    .where("name", "=", name)
    .returning("id")
    .executeTakeFirst();
  return deleted !== undefined;
}

/**
 * Pauses or resumes a schedule, or returns false if it doesn't exist or is
 * already in that state. Pausing is one statement. Resuming locks the row, then
 * clears paused_at and, for a repeating schedule, moves next_fire_at to the
 * first tick after now, so the ticks skipped while paused start no runs. A
 * one-time schedule keeps its moment.
 */
async function setSchedulePaused({
  workflow,
  name,
  paused,
}: ScheduleName & { paused: boolean }): Promise<boolean> {
  if (paused) {
    const updated = await db
      .updateTable("schedules")
      .set({ paused_at: sql<Date>`now()` })
      .where("workflow", "=", workflow)
      .where("name", "=", name)
      .where("paused_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    return updated !== undefined;
  }
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom("schedules")
      .select(["id", "cron", "paused_at"])
      .where("workflow", "=", workflow)
      .where("name", "=", name)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.paused_at === null) return false;

    await trx
      .updateTable("schedules")
      .set({
        paused_at: null,
        ...(row.cron !== null
          ? { next_fire_at: nextFireAfter({ cron: row.cron, after: await databaseNow(trx) }) }
          : {}),
      })
      .where("id", "=", row.id)
      .execute();
    return true;
  });
}

/** The most due schedules one fireDueSchedules call handles, so one call can't run for ever. */
const MAX_FIRES_PER_CALL = 100;

/**
 * The oldest run this schedule started that hasn't finished, if there is one.
 * A finished run that was redriven is unfinished again.
 */
function unfinishedRunOf({ trx, scheduleId }: { trx: Tx; scheduleId: string }) {
  return trx
    .selectFrom("workflow_runs")
    .select("id")
    .where("schedule_id", "=", scheduleId)
    .where("finished_at", "is", null)
    .orderBy("created_at")
    .orderBy("id")
    .limit(1)
    .executeTakeFirst();
}

/**
 * Starts a run for each due, unpaused schedule of the given workflows and moves
 * it to its next tick, and returns how many runs it started. A schedule of any
 * other workflow is not looked at.
 *
 * Each firing is one transaction: lock the due schedule's row, start the run,
 * and move next_fire_at forward (to null for a one-time schedule, which has no
 * more ticks). They commit together, so a schedule is never left due after its
 * run started, or advanced without its run. `scheduledRunFor` supplies the
 * run's workflow and concurrency group from the row's input.
 *
 * A tick that finds a run the schedule started still unfinished starts no run.
 * It writes a schedule_tick_skipped event on that run, which is the one thing
 * the skipped tick has to do with, and the schedule still moves forward. The
 * check takes no lock on the run: the schedule's row lock means no other firing
 * can be starting one, and a run that finishes a moment later only means a
 * tick was skipped that needn't have been.
 *
 * `scheduledRunFor` runs the workflow's code, which may throw. Then no run is
 * started: the error's message is saved as the schedule's last_error, and the
 * schedule is left due, to be tried again on the next call. The rest of this
 * call passes it over, so the schedules due after it still fire. Starting a
 * run clears last_error.
 *
 * The lock is FOR UPDATE SKIP LOCKED, like claimStep's: an orchestrator that
 * finds the row locked by another doesn't wait for it, it moves on, and by the
 * time it looks again the row is no longer due. So a tick starts one run however
 * many orchestrators run, and an edit holding the row makes a firing skip it
 * rather than wait. If that were ever wrong, the second insert would break the
 * unique (schedule_id, scheduled_for) on workflow_runs and fail loudly; nothing
 * here catches it.
 *
 * A schedule far behind (no orchestrator was running) fires once, for its old
 * tick, and resumes from the first tick after now: no backlog of runs. "Now" is
 * the database's, read in the same statement that finds the due row.
 *
 * The schedule's row lock is the outermost: it is taken before the group's
 * lock that starting a run takes. The skipped tick's event takes only the
 * key-share lock every event takes on its run. Nothing holding a run's or a
 * group's lock ever asks for a schedule's row.
 */
async function fireDueSchedules({
  workflows,
  scheduledRunFor,
}: {
  workflows: WorkflowDefinition[];
  scheduledRunFor: (schedule: ScheduleName & { input: unknown }) => ScheduledRun;
}): Promise<number> {
  if (workflows.length === 0) return 0;

  let started = 0;
  /** The ids of schedules that failed in this call. They stay due, so the search has to pass them over. */
  const failed: string[] = [];
  for (let i = 0; i < MAX_FIRES_PER_CALL; i++) {
    const fired = await db.transaction().execute(async (trx) => {
      const due = await trx
        .selectFrom("schedules")
        .select([
          "id",
          "workflow",
          "name",
          "cron",
          "input",
          "next_fire_at",
          sql<Date>`now()`.as("now"),
        ])
        .where("workflow", "in", namesOf(workflows))
        .where("paused_at", "is", null)
        .where("next_fire_at", "<=", sql<Date>`now()`)
        .$if(failed.length > 0, (query) => query.where("id", "not in", failed))
        .orderBy("next_fire_at")
        .orderBy("id")
        .limit(1)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!due) return null;

      // Due rows have a next_fire_at: the query above compares it.
      const scheduledFor = due.next_fire_at!;
      const unfinished = await unfinishedRunOf({ trx, scheduleId: due.id });
      if (unfinished) {
        await emit({
          trx,
          runId: unfinished.id,
          type: "schedule_tick_skipped",
          detail: { schedule: due.name, scheduledFor },
        });
      } else {
        let scheduledRun: ScheduledRun;
        try {
          scheduledRun = scheduledRunFor({
            workflow: due.workflow,
            name: due.name,
            input: due.input,
          });
        } catch (err) {
          await trx
            .updateTable("schedules")
            .set({ last_error: errorMessage(err) })
            .where("id", "=", due.id)
            .execute();
          failed.push(due.id);
          return "failed";
        }
        const { definition, concurrency } = scheduledRun;
        await insertRun({
          trx,
          definition,
          input: due.input,
          concurrency,
          schedule: { id: due.id, name: due.name, scheduledFor },
        });
      }

      const after = new Date(Math.max(scheduledFor.getTime(), due.now.getTime()));
      await trx
        .updateTable("schedules")
        .set({
          next_fire_at: due.cron === null ? null : nextFireAfter({ cron: due.cron, after }),
          ...(unfinished ? {} : { last_fired_at: due.now, last_error: null }),
        })
        .where("id", "=", due.id)
        .execute();
      return unfinished ? "skipped" : "started";
    });
    if (!fired) break;
    if (fired === "started") started++;
  }
  return started;
}

/**
 * Hands the outbox's due messages to `publish` and deletes them, in one
 * transaction: if `publish` throws, the delete is undone and the rows are
 * there for the next call. If the commit fails after a publish went out, the
 * message is published again: at least once, not exactly once.
 *
 * Every `work_ready` row means the same thing, so however many there are, one
 * message is published for them. A `run_cancelled` message is published for
 * each run that has one. A second relay running at the same moment waits for this one's
 * delete, and then finds those rows gone.
 */
async function relayMessages({
  publish,
}: {
  publish: (message: EngineMessage) => Promise<void>;
}): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const rows = await trx
      .deleteFrom("outbox")
      // A retry's message waits here until its step can be claimed.
      .where("available_at", "<=", sql<Date>`now()`)
      .returning(["type", "run_id"])
      .execute();
    if (rows.some((row) => row.type === "work_ready")) await publish({ type: "work_ready" });
    const cancelled = new Set(rows.flatMap((row) => row.run_id ?? []));
    for (const runId of cancelled) await publish({ type: "run_cancelled", runId });
    return rows.length;
  });
}

export function createPostgresStore(): WorkflowStore {
  return {
    getRun,
    startRun,
    advanceRun,
    claimStep,
    completeStep,
    failStep,
    extendLease,
    sweepExpiredLeases,
    deleteFinishedRuns,
    redriveRun,
    cancelRun,
    sendSignal,
    listSchedules,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    setSchedulePaused,
    fireDueSchedules,
    relayMessages,
    close: () => db.destroy(),
  };
}
