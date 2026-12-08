-- The Postgres store's schema. db/schema.gen.ts is generated from it
-- (pnpm db:types), and Docker Compose and the tests apply it.
--
-- What is saved:
--   workflows                         what can be run
--   schedules                         what is started by the clock
--   workflow_runs, step_runs, events  what has been run, and what happened
--   signals                           what was sent to a run and not yet taken
--   outbox                            messages for workers
--
-- Everything lives in a Postgres schema of its own, named ratchet, so the
-- tables and types can share a database with tables of any name.

CREATE SCHEMA ratchet;

CREATE TYPE ratchet.workflow_run_status AS ENUM (
  'queued',    -- created or redriven, and its code hasn't run since
  'running',
  'succeeded',
  'failed',
  'cancelled'  -- stopped on purpose, by cancelRun
);

CREATE TYPE ratchet.step_run_status AS ENUM (
  'ready',     -- can be claimed now
  'running',
  'succeeded',
  'failed',
  'skipped',   -- asked for, but its run finished before it was started
  'sleeping',  -- a sleep whose time hasn't passed
  'waiting',   -- a wait whose signal hasn't come
  'timed_out'  -- a wait whose time ran out before its signal came
);

-- What a row of step_runs is: a step, which a worker runs; a sleep, which
-- nobody runs and which is over when its time has passed; or a wait, which
-- nobody runs and which is over when a signal of its name comes.
CREATE TYPE ratchet.step_kind AS ENUM ('step', 'sleep', 'wait');

-- Why a step, and so its run, failed. Statuses say what can happen next, and
-- every failure is final; this says why, which tells you what to do about it.
CREATE TYPE ratchet.failure_reason AS ENUM (
  'non_retryable',      -- the step threw a NonRetryableError, like a declined payment
  'attempts_exhausted', -- it kept throwing until it ran out of attempts
  'lost_worker',        -- it kept losing its worker until it ran out of attempts
  'unknown_step',       -- the workflow's code never asked for the step when a worker went to run it
  'nondeterministic',   -- the workflow didn't take the path its saved steps say it took before
  'workflow_error',     -- the workflow's own code threw an error that wasn't a step's
  'cancelled'           -- a step only: it was running when its run was cancelled or finished without it
);

-- One row per version of a workflow, saved by sync. A workflow is code, so
-- there is nothing else to save about it: a run belongs to the version it
-- started on, and only workers with that version work on it.
CREATE TABLE ratchet.workflows (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  -- The `version` its author gave the definition, such as "2".
  version     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

-- One row per schedule: a workflow to start, when, and with what. Created and
-- changed through the engine; the orchestrator fires a schedule when
-- next_fire_at has passed and it isn't paused.
CREATE TABLE ratchet.schedules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow      text NOT NULL,            -- the workflow's name
  name          text NOT NULL,
  -- Null for a schedule that fires once, at next_fire_at.
  cron          text,
  -- What each of its runs starts with.
  input         jsonb NOT NULL DEFAULT '{}',
  -- Set while the schedule is paused. A paused schedule skips its ticks.
  paused_at     timestamptz,
  -- Null once a one-time schedule has fired: it has nothing more to fire.
  next_fire_at  timestamptz,
  -- When it last started a run. A tick skipped because its last run was still
  -- going leaves this alone, and is recorded as an event on that run.
  last_fired_at timestamptz,
  -- Why the schedule's last try at starting a run failed. The schedule stays
  -- due and is tried again each round. Null once a run is started, or once the
  -- schedule's input is changed.
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- A repeating schedule always has a next tick.
  CHECK (cron IS NULL OR next_fire_at IS NOT NULL),
  UNIQUE (workflow, name)
);

-- Lets the orchestrator find due schedules without reading them all.
CREATE INDEX schedules_due_idx ON ratchet.schedules (next_fire_at) WHERE paused_at IS NULL;

CREATE TABLE ratchet.workflow_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES ratchet.workflows (id),
  -- The workflow's version when the run started, copied from workflows so it
  -- can be read here without a join. A run never changes version.
  workflow_version text NOT NULL,
  status      ratchet.workflow_run_status NOT NULL DEFAULT 'queued',
  input       jsonb NOT NULL DEFAULT '{}',
  -- Set by the caller. Starting a run with a key already used returns that run.
  idempotency_key text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz,
  -- Set when the workflow's code should be run again, from this moment on. Now,
  -- when something has happened that it should see: the run was created or
  -- redriven (and, in a group, given a slot), a step failed for good with no
  -- worker at hand, or a signal came that it is waiting for. Later, for a run
  -- that is sleeping or waiting for a signal: when the first sleep is over or
  -- wait times out. A worker with the run's version runs the code and sets it again.
  advance_at  timestamptz,
  -- What the workflow's code returned. Null until the run succeeds.
  output      jsonb,
  -- The message the run failed with. Null unless it did.
  error       text,
  -- Why the run failed: its step's reason, if a step failed it.
  failure_reason ratchet.failure_reason,
  -- The run's concurrency group and how many of its runs may be in progress at
  -- once, both from the workflow when the run started. Null: the run is in no group.
  concurrency_key   text,
  concurrency_limit int CHECK (concurrency_limit > 0),
  -- When a run in a group was given a slot. Null while it waits for one, and
  -- for a run in no group. A slot is held from here until finished_at.
  admitted_at timestamptz,
  -- Set for a run a schedule started: the schedule's id, and the tick it was
  -- for. Not a foreign key, so that deleting a schedule touches only the
  -- schedule's row and never locks or updates its runs.
  schedule_id   uuid,
  scheduled_for timestamptz,
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  CHECK ((concurrency_key IS NULL) = (concurrency_limit IS NULL)),
  CHECK ((schedule_id IS NULL) = (scheduled_for IS NULL)),
  -- A schedule starts at most one run per tick. The schedule's row lock is
  -- what keeps to that; this makes a mistake in it fail instead of run twice.
  UNIQUE (schedule_id, scheduled_for)
);

-- Keyset pagination for the runs list, with and without a status filter.
CREATE INDEX workflow_runs_list_idx ON ratchet.workflow_runs (created_at DESC, id DESC);
CREATE INDEX workflow_runs_status_list_idx ON ratchet.workflow_runs (status, created_at DESC, id DESC);

-- Finds the runs that have been finished the longest, to delete them once
-- they are older than an engine's retentionMs.
CREATE INDEX workflow_runs_finished_idx ON ratchet.workflow_runs (finished_at) WHERE finished_at IS NOT NULL;

-- Counts a group's slots and finds its oldest waiting run, among unfinished runs only.
CREATE INDEX workflow_runs_group_idx ON ratchet.workflow_runs (concurrency_key, created_at, id)
  WHERE concurrency_key IS NOT NULL AND finished_at IS NULL;

-- Finds a schedule's unfinished run, which makes its next tick start nothing.
CREATE INDEX workflow_runs_schedule_open_idx ON ratchet.workflow_runs (schedule_id, created_at, id)
  WHERE schedule_id IS NOT NULL AND finished_at IS NULL;

-- Lets a worker find a run whose code is due to be run.
CREATE INDEX workflow_runs_advance_idx ON ratchet.workflow_runs (advance_at)
  WHERE advance_at IS NOT NULL;

-- One row per step, sleep or wait a run's code has asked for, created when it
-- asks. A sleep is `sleeping` and then `succeeded`. A wait is `waiting` and
-- then `succeeded`, with its signal's payload as its output, or `timed_out`.
-- Either is `skipped` if its run finished first. Neither is ever claimed, so
-- the columns about attempts, workers and leases stay empty for them.
CREATE TABLE ratchet.step_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid NOT NULL REFERENCES ratchet.workflow_runs (id) ON DELETE CASCADE,
  name        text NOT NULL,
  kind        ratchet.step_kind NOT NULL DEFAULT 'step',
  -- The order in which the workflow asked for its steps, sleeps and waits.
  position    int  NOT NULL,
  status      ratchet.step_run_status NOT NULL DEFAULT 'ready',
  -- The settings the workflow gave where it asked for the step. Null means the
  -- engine's default.
  lease_ms     int CHECK (lease_ms > 0),
  max_attempts int CHECK (max_attempts > 0),
  backoff_ms   int CHECK (backoff_ms >= 0),
  timeout_ms   int CHECK (timeout_ms > 0),
  -- How many times the step has been claimed. A late result from an earlier
  -- attempt doesn't match and is refused.
  attempt     int  NOT NULL DEFAULT 0,
  worker_id   text,
  output      jsonb,
  error       text,
  -- When a ready step can be claimed. For a sleep: when it is over. For a
  -- wait: when it times out.
  ready_at    timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz,
  -- While running: the worker owns the step until then, unless it extends the
  -- lease with a heartbeat. After that, the orchestrator makes the step ready again.
  lease_expires_at timestamptz,
  -- Set exactly when the step has failed.
  failure_reason ratchet.failure_reason,
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  CHECK (status <> 'sleeping' OR kind = 'sleep'),
  CHECK (kind <> 'sleep' OR status IN ('sleeping', 'succeeded', 'skipped')),
  CHECK (status NOT IN ('waiting', 'timed_out') OR kind = 'wait'),
  CHECK (kind <> 'wait' OR status IN ('waiting', 'succeeded', 'timed_out', 'skipped')),
  UNIQUE (run_id, name),
  UNIQUE (run_id, position)
);

-- Small because it covers only claimable steps, however much history builds up.
-- Also serves retries: a step waiting to retry is ready with ready_at in the future.
CREATE INDEX step_runs_claim_idx ON ratchet.step_runs (ready_at, id) WHERE status = 'ready';
-- Lets the orchestrator find expired leases without scanning finished steps.
CREATE INDEX step_runs_lease_idx ON ratchet.step_runs (lease_expires_at) WHERE status = 'running';

-- One row per signal sent to a run that no wait has taken. A wait takes the
-- oldest signal of its own name: the row is deleted and its payload becomes
-- the wait's output. So a signal sent before its wait is asked for is kept
-- here until then.
CREATE TABLE ratchet.signals (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id     uuid NOT NULL REFERENCES ratchet.workflow_runs (id) ON DELETE CASCADE,
  name       text NOT NULL,
  payload    jsonb NOT NULL DEFAULT 'null',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX signals_run_idx ON ratchet.signals (run_id, name, id);

-- Append-only history, written in the same transaction as each state change.
CREATE TABLE ratchet.events (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id    uuid NOT NULL REFERENCES ratchet.workflow_runs (id) ON DELETE CASCADE,
  step_name text,
  type      text NOT NULL,
  attempt   int,
  worker_id text,
  detail    jsonb,
  -- clock_timestamp, not now(): now() is frozen at the start of a transaction.
  at        timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX events_run_idx ON ratchet.events (run_id, id);

-- One row per message, saved in the same transaction as the change it is
-- about, so there is a message exactly when the change was saved.
CREATE TABLE ratchet.outbox (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- 'work_ready': there is a run to advance or a step to claim. It doesn't say
  -- which.
  -- 'run_cancelled': a run was cancelled while a worker was running one of its
  -- steps.
  type         text NOT NULL,
  -- The run a 'run_cancelled' message is about. Not a foreign key: a message
  -- needs nothing from the run's row.
  run_id       uuid,
  -- The message means nothing before this. Later than created_at for a step
  -- waiting to retry: its message waits with it.
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((type = 'run_cancelled') = (run_id IS NOT NULL))
);

CREATE INDEX outbox_available_idx ON ratchet.outbox (available_at, id);
