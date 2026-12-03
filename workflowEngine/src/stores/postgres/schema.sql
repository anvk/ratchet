-- The Postgres store's schema. db/schema.gen.ts is generated from it
-- (pnpm db:types), and Docker Compose and the tests apply it.
--
-- What is saved:
--   workflows                         what can be run
--   workflow_runs, step_runs, events  what has been run, and what happened

CREATE TYPE workflow_run_status AS ENUM (
  'queued',    -- created or redriven, and its code hasn't run since
  'running',
  'succeeded',
  'failed',
  'cancelled'  -- stopped on purpose, by cancelRun
);

CREATE TYPE step_run_status AS ENUM (
  'ready',     -- can be claimed now
  'running',
  'succeeded',
  'failed',
  'skipped'    -- asked for, but its run finished before it was started
);

-- Why a step, and so its run, failed. Statuses say what can happen next, and
-- every failure is final; this says why, which tells you what to do about it.
CREATE TYPE failure_reason AS ENUM (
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
CREATE TABLE workflows (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  -- The `version` its author gave the definition, such as "2".
  version     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

CREATE TABLE workflow_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES workflows (id),
  -- The workflow's version when the run started, copied from workflows so it
  -- can be read here without a join. A run never changes version.
  workflow_version text NOT NULL,
  status      workflow_run_status NOT NULL DEFAULT 'queued',
  input       jsonb NOT NULL DEFAULT '{}',
  -- Set by the caller. Starting a run with a key already used returns that run.
  idempotency_key text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz,
  -- Set when something has happened that the workflow's code should see: the
  -- run was created or redriven (and, in a group, given a slot), or a step
  -- failed for good with no worker at hand. A worker with the run's version
  -- runs the code again and clears it.
  advance_at  timestamptz,
  -- What the workflow's code returned. Null until the run succeeds.
  output      jsonb,
  -- The message the run failed with. Null unless it did.
  error       text,
  -- Why the run failed: its step's reason, if a step failed it.
  failure_reason failure_reason,
  -- The run's concurrency group and how many of its runs may be in progress at
  -- once, both from the workflow when the run started. Null: the run is in no group.
  concurrency_key   text,
  concurrency_limit int CHECK (concurrency_limit > 0),
  -- When a run in a group was given a slot. Null while it waits for one, and
  -- for a run in no group. A slot is held from here until finished_at.
  admitted_at timestamptz,
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  CHECK ((concurrency_key IS NULL) = (concurrency_limit IS NULL))
);

-- Keyset pagination for the runs list, with and without a status filter.
CREATE INDEX workflow_runs_list_idx ON workflow_runs (created_at DESC, id DESC);
CREATE INDEX workflow_runs_status_list_idx ON workflow_runs (status, created_at DESC, id DESC);

-- Counts a group's slots and finds its oldest waiting run, among unfinished runs only.
CREATE INDEX workflow_runs_group_idx ON workflow_runs (concurrency_key, created_at, id)
  WHERE concurrency_key IS NOT NULL AND finished_at IS NULL;

-- Lets a worker find a run whose code is waiting to be run.
CREATE INDEX workflow_runs_advance_idx ON workflow_runs (advance_at)
  WHERE advance_at IS NOT NULL;

-- One row per step a run's code has asked for, created when it asks.
CREATE TABLE step_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid NOT NULL REFERENCES workflow_runs (id) ON DELETE CASCADE,
  name        text NOT NULL,
  -- The order in which the workflow asked for its steps.
  position    int  NOT NULL,
  status      step_run_status NOT NULL DEFAULT 'ready',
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
  ready_at    timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz,
  -- While running: the worker owns the step until then, unless it extends the
  -- lease with a heartbeat. After that, the orchestrator makes the step ready again.
  lease_expires_at timestamptz,
  -- Set exactly when the step has failed.
  failure_reason failure_reason,
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  UNIQUE (run_id, name),
  UNIQUE (run_id, position)
);

-- Small because it covers only claimable steps, however much history builds up.
-- Also serves retries: a step waiting to retry is ready with ready_at in the future.
CREATE INDEX step_runs_claim_idx ON step_runs (ready_at, id) WHERE status = 'ready';
-- Lets the orchestrator find expired leases without scanning finished steps.
CREATE INDEX step_runs_lease_idx ON step_runs (lease_expires_at) WHERE status = 'running';

-- Append-only history, written in the same transaction as each state change.
CREATE TABLE events (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id    uuid NOT NULL REFERENCES workflow_runs (id) ON DELETE CASCADE,
  step_name text,
  type      text NOT NULL,
  attempt   int,
  worker_id text,
  detail    jsonb,
  -- clock_timestamp, not now(): now() is frozen at the start of a transaction.
  at        timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX events_run_idx ON events (run_id, id);
