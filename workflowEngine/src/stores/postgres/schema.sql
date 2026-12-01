-- The Postgres store's schema. db/schema.gen.ts is generated from it
-- (pnpm db:types), and Docker Compose and the tests apply it.
--
-- What is saved:
--   workflows                         what can be run
--   workflow_runs, step_runs, events  what has been run, and what happened

CREATE TYPE workflow_run_status AS ENUM ('queued', 'running', 'succeeded', 'failed');

CREATE TYPE step_run_status AS ENUM (
  'ready',     -- can be claimed now
  'running',
  'succeeded',
  'failed',
  'skipped'    -- asked for, but its run finished before it did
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
  -- Set while the workflow's code is waiting to be run: from when the run is
  -- created until a worker with its version runs the code for the first time.
  advance_at  timestamptz,
  -- What the workflow's code returned. Null until the run succeeds.
  output      jsonb,
  -- Why the run failed. Null unless it did.
  error       text
);

-- Keyset pagination for the runs list, with and without a status filter.
CREATE INDEX workflow_runs_list_idx ON workflow_runs (created_at DESC, id DESC);
CREATE INDEX workflow_runs_status_list_idx ON workflow_runs (status, created_at DESC, id DESC);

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
  -- The lease the workflow gave where it asked for the step. Null means the
  -- engine's default.
  lease_ms    int CHECK (lease_ms > 0),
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
  UNIQUE (run_id, name),
  UNIQUE (run_id, position)
);

-- Small because it covers only claimable steps, however much history builds up.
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
