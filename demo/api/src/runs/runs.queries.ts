import { WORKFLOW_RUN_STATUSES } from "@ratchet/engine";
import { db, type WorkflowRunStatus } from "@ratchet/engine/postgres";
import { sql } from "kysely";
import { encodeCursor } from "./runs.schemas.ts";

// The read side: shapes the client needs. These only ever SELECT. Every state
// change goes through the engine, so its transactions and events stay intact.

/**
 * One page of runs, newest first, with how many runs there are of each status.
 * With `workflow` and `schedule`, both the page and the counts are of the runs
 * that schedule started.
 */
export async function listRuns({
  status,
  workflow,
  schedule,
  cursor,
  limit,
}: {
  status?: WorkflowRunStatus;
  workflow?: string;
  schedule?: string;
  cursor?: { at: string; id: string };
  limit: number;
}) {
  let query = db
    .selectFrom("workflow_runs as r")
    .innerJoin("workflows as w", "w.id", "r.workflow_id")
    .leftJoin("schedules as s", "s.id", "r.schedule_id")
    .select((eb) => [
      "r.id",
      "w.name as workflow",
      "r.status",
      "r.error",
      "r.failure_reason",
      "r.created_at",
      "r.started_at",
      "r.finished_at",
      "r.scheduled_for",
      "s.name as schedule",
      // Formatted in SQL to keep the microseconds a JavaScript Date would
      // lose, which would otherwise make the cursor skip or repeat rows.
      sql<string>`to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        "cursor_at",
      ),
      // A count is never null, but Kysely types any subquery as nullable.
      eb.fn
        .coalesce(
          eb
            .selectFrom("step_runs as sr")
            .whereRef("sr.run_id", "=", "r.id")
            .select(sql<number>`count(*)::int`.as("n")),
          sql<number>`0`,
        )
        .as("steps_total"),
      eb.fn
        .coalesce(
          eb
            .selectFrom("step_runs as sr")
            .whereRef("sr.run_id", "=", "r.id")
            .where("sr.status", "=", "succeeded")
            .select(sql<number>`count(*)::int`.as("n")),
          sql<number>`0`,
        )
        .as("steps_done"),
    ])
    .orderBy("r.created_at", "desc")
    .orderBy("r.id", "desc")
    .limit(limit + 1);

  if (status) query = query.where("r.status", "=", status);
  if (workflow && schedule) {
    query = query.where("w.name", "=", workflow).where("s.name", "=", schedule);
  }
  if (cursor) {
    query = query.where(
      sql<boolean>`(r.created_at, r.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`,
    );
  }

  const rows = await query.execute();
  const page = rows.slice(0, limit);
  const last = page.at(-1);

  let counts = db
    .selectFrom("workflow_runs as r")
    .select(["r.status", sql<number>`count(*)::int`.as("count")])
    .groupBy("r.status");
  if (workflow && schedule) {
    counts = counts
      .innerJoin("schedules as s", "s.id", "r.schedule_id")
      .where("s.workflow", "=", workflow)
      .where("s.name", "=", schedule);
  }
  const countRows = await counts.execute();

  return {
    runs: page.map(({ cursor_at, ...run }) => run),
    next_cursor: rows.length > limit && last ? encodeCursor(last.cursor_at, last.id) : null,
    counts: Object.fromEntries(
      WORKFLOW_RUN_STATUSES.map((s) => [s, countRows.find((row) => row.status === s)?.count ?? 0]),
    ) as Record<WorkflowRunStatus, number>,
  };
}

export async function getRun(id: string) {
  const run = await db
    .selectFrom("workflow_runs as r")
    .innerJoin("workflows as w", "w.id", "r.workflow_id")
    .leftJoin("schedules as s", "s.id", "r.schedule_id")
    .select([
      "r.id",
      "r.status",
      "r.error",
      "r.failure_reason",
      "r.input",
      "r.created_at",
      "r.started_at",
      "r.finished_at",
      "r.scheduled_for",
      "s.name as schedule",
      "w.name as workflow",
      "r.workflow_version",
      "r.output",
    ])
    .where("r.id", "=", id)
    .executeTakeFirst();
  if (!run) return undefined;

  const steps = await db
    .selectFrom("step_runs as sr")
    .select([
      "sr.name",
      "sr.kind",
      "sr.position",
      "sr.status",
      "sr.attempt",
      "sr.worker_id",
      "sr.output",
      "sr.error",
      "sr.failure_reason",
      "sr.ready_at",
      "sr.started_at",
      "sr.finished_at",
    ])
    .where("sr.run_id", "=", id)
    .orderBy("sr.position")
    .execute();

  return { run, steps };
}

export function listRunEvents(runId: string) {
  return db
    .selectFrom("events")
    .select(["id", "step_name", "type", "attempt", "worker_id", "detail", "at"])
    .where("run_id", "=", runId)
    .orderBy("id")
    .execute();
}
