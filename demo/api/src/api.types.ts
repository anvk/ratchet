// The JSON the HTTP API sends: snake_case fields, dates as ISO strings. The
// route handlers are checked against these types, and the client imports them
// through "@ratchet/api/types".
//
// Safe to import in a browser: this file only imports types.

import type {
  FailureReason,
  StepKind,
  StepRunStatus,
  WorkflowRunStatus,
} from "@ratchet/engine/constants";

/** `400`, `404` and other errors. `issues` lists what was wrong with a malformed request. */
export interface ErrorResponse {
  error: string;
  issues?: unknown[];
}

/**
 * A ready-made input the dashboard offers when starting a workflow. Not part of
 * the engine: the app serving the API passes presets in, by workflow name.
 */
export interface Preset<Input extends object = object> {
  label: string;
  input: Input;
}

/**
 * The display text the dashboard shows for a workflow and its steps. Not part of
 * the engine: the app serving the API passes labels in, by workflow name.
 */
export interface WorkflowLabels {
  title: string;
  description: string;
  /**
   * By step name. `after` names the steps this one follows, for drawing the
   * workflow. It is the app's own description of its workflow: nothing checks
   * it against what the workflow's code does.
   */
  steps: Record<string, { title: string; description: string; after?: string[] }>;
}

/** A step as the app's labels describe it: its text, and the steps it follows. */
export interface OutlineStep {
  name: string;
  title: string;
  /** Null if the app's labels have none for this step. */
  description: string | null;
  /** The steps the labels say this one follows. Empty for one that starts the workflow. */
  after: string[];
}

/**
 * A workflow that can be started, from the registry. Titles and descriptions
 * come from the app's labels; without them the title is made from the name and
 * the description is null. `GET /workflows`
 */
export interface WorkflowInfo {
  name: string;
  title: string;
  description: string | null;
  /** Empty if the app gave none for this workflow. */
  presets: Preset[];
  /**
   * The steps the app's labels name for this workflow, with what each follows.
   * A workflow is code, so this is the app's description of it, not a list of
   * what a run will do: a run asks for steps as it goes.
   */
  steps: OutlineStep[];
}

export interface WorkflowsResponse {
  workflows: WorkflowInfo[];
}

/**
 * `POST /runs` with `{ workflow, input?, idempotency_key? }`. Returns `201`, or
 * `400` for an unknown workflow. A repeated idempotency key starts nothing and
 * returns the existing run's id.
 */
export interface StartRunResponse {
  id: string;
}

/** A run in the runs list. */
export interface RunSummary {
  id: string;
  workflow: string;
  workflow_title: string;
  status: WorkflowRunStatus;
  /** The message the run failed with. Null unless it did. */
  error: string | null;
  /** Why the run failed: its step's reason, if a step failed it. Null unless failed. */
  failure_reason: FailureReason | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** How many steps the run has asked for so far. It grows as the run goes. */
  steps_total: number;
  steps_done: number;
  /**
   * The name of the schedule that started the run. Null for a run started by a
   * call, or if its schedule has been deleted.
   */
  schedule: string | null;
  /** The time the schedule was due, for a run a schedule started. Null otherwise. */
  scheduled_for: string | null;
}

/**
 * `GET /runs?status=&workflow=&schedule=&cursor=&limit=`, newest first. Pass
 * `next_cursor` back as `cursor` for the next page. `limit` is 1 to 200,
 * default 50. `workflow` and `schedule` go together and name a schedule: the
 * runs and the counts are then only of the runs that schedule started.
 */
export interface RunsResponse {
  runs: RunSummary[];
  next_cursor: string | null;
  /** Runs of each status, across all pages, of the schedule if one was named. */
  counts: Record<WorkflowRunStatus, number>;
}

/** A schedule of a workflow, with when it next fires. */
export interface ScheduleInfo {
  /** The workflow's name. */
  workflow: string;
  /** The workflow's display title from the app's labels, or one made from its name. */
  workflow_title: string;
  /** The schedule's name, which is unique among the workflow's schedules. */
  name: string;
  /** Five fields, in UTC. Null for a schedule that fires once. */
  cron: string | null;
  /** Null once a schedule that fires once has fired. */
  next_fire_at: string | null;
  /** Null until it has fired once. */
  last_fired_at: string | null;
  /** What each of its runs starts with. */
  input: unknown;
  /** When it was paused. Null unless paused. */
  paused_at: string | null;
  /**
   * Why its last try at starting a run failed. Null once it starts one. While
   * it is set, the schedule is still due and is tried again every round.
   */
  last_error: string | null;
}

/** The schedule a change was made to, returned by the routes that change one. */
export interface ScheduleRef {
  workflow: string;
  name: string;
}

/**
 * `POST /schedules` with `{ workflow, name, cron or at, input? }` creates a
 * schedule and returns `201` with its `{ workflow, name }`. `cron` repeats it;
 * `at`, an ISO date, fires it once. `400` for an unknown workflow, a cron that
 * doesn't parse or never fires, an `at` that has passed, or both or neither of
 * `cron` and `at`; `409` if the workflow already has a schedule with this name.
 *
 * `PATCH /schedules/:workflow/:name` with `{ cron?, at?, input? }` changes a
 * schedule. `400` as above, or for an empty body or one that would switch the
 * schedule between repeating and firing once; `404` if there is no such
 * schedule, or it fires once and already has.
 *
 * `DELETE /schedules/:workflow/:name` removes a schedule, keeping the runs it
 * started. `404` if it doesn't exist.
 *
 * `POST /schedules/:workflow/:name/pause` and `.../resume` return the schedule's
 * `{ workflow, name }`. `404` if it doesn't exist; `409` if it is already
 * paused, or isn't paused.
 */

/** `GET /schedules`, ordered by workflow, then name. */
export interface SchedulesResponse {
  schedules: ScheduleInfo[];
}

/**
 * A step, sleep or wait of a run, with the title and description from the
 * app's labels, or a title made from its name.
 */
export interface Step {
  name: string;
  /** A step, which a worker runs; a sleep; or a wait for a signal of this name. */
  kind: StepKind;
  title: string;
  /** Null if the app's labels have none for this step. */
  description: string | null;
  /** The order in which the workflow asked for its steps. */
  position: number;
  status: StepRunStatus;
  /** How many times the step has been claimed. 0 until a worker takes it. */
  attempt: number;
  worker_id: string | null;
  output: unknown;
  /** The step's error, or while it waits to retry, its last attempt's. */
  error: string | null;
  /** Why the step failed. Null unless failed. */
  failure_reason: FailureReason | null;
  /**
   * When the step can be claimed. In the future while it waits to retry. For
   * a sleep: when it is over. For a wait: when it times out.
   */
  ready_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/**
 * `GET /runs/:id`, with steps ordered by position. `outline` is how the app's
 * labels describe the run's workflow, whether or not the run has reached each
 * step; empty if the app gave no labels. `404` if the run doesn't exist.
 */
export interface RunDetail {
  run: Omit<RunSummary, "steps_total" | "steps_done"> & {
    input: unknown;
    /** The `version` the workflow's definition had when the run started. */
    workflow_version: string;
    /** What the workflow returned. Null unless the run succeeded. */
    output: unknown;
    workflow_description: string | null;
  };
  steps: Step[];
  outline: OutlineStep[];
}

/**
 * `POST /runs/:id/redrive` resumes a failed or cancelled run from the steps
 * that didn't succeed, and returns `{ id }` like starting a run. `404` if the
 * run doesn't exist, `409` unless it was cancelled or failed for a reason in
 * REDRIVABLE_FAILURE_REASONS.
 */

/**
 * `POST /runs/:id/cancel` stops a run that hasn't finished, and returns
 * `{ id }`. `404` if the run doesn't exist, `409` if it has finished.
 */

/**
 * `POST /runs/:id/signals` with `{ name, payload? }` sends a signal to a run,
 * for its workflow's wait of that name, and returns `{ id }`. `400` for an
 * empty name, `404` if the run doesn't exist, `409` if it has finished.
 */

/**
 * One entry in a run's history. `type` is one of `run_queued`, `run_waiting`,
 * `run_admitted`, `run_started`, `run_succeeded`, `run_failed`,
 * `run_redriven`, `run_cancelled`, `step_ready`, `step_claimed`,
 * `step_succeeded`, `step_failed`, `step_skipped`, `step_lease_expired`,
 * `step_retry_scheduled`, `sleep_started`, `sleep_finished`, `sleep_skipped`,
 * `wait_started`, `wait_finished`, `wait_timed_out`, `wait_skipped`,
 * `signal_received` (with the signal's name in `detail.signal`) or
 * `schedule_tick_skipped` (a tick of the run's schedule that started nothing
 * because this run was still going).
 */
export interface RunEvent {
  id: string;
  step_name: string | null;
  type: string;
  attempt: number | null;
  worker_id: string | null;
  detail: unknown;
  at: string;
}

/** `GET /runs/:id/events`, oldest first. */
export interface EventsResponse {
  events: RunEvent[];
}
