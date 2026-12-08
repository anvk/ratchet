import { adminUrl, TEST_DATABASE, testDatabaseUrl } from "./test-env.ts";

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import pg from "pg";
import {
  advance,
  FINISHED_RUN_STATUSES,
  type AdvanceRun,
  type MessageBroker,
  type StepDefaults,
  type WorkflowDefinition,
} from "../src/index.ts";
import { createPostgresMessageBroker } from "../src/messageBrokers/postgres/index.ts";
import { createPostgresStore, db } from "../src/stores/postgres/index.ts";

const WORKER = fileURLToPath(new URL("./fixtures/worker.ts", import.meta.url));
const SCHEMA = fileURLToPath(new URL("../src/stores/postgres/schema.sql", import.meta.url));

export const store = createPostgresStore();

const broker = createPostgresMessageBroker();

/**
 * The message broker for every engine a test creates. Closing one of those
 * engines leaves it open for the others; stopWorkers closes it.
 */
export const messageBroker: MessageBroker = { ...broker, close: async () => {} };

/** Engine defaults for tests that call the store by hand, with a long lease and time limit. */
export const defaults: StepDefaults = {
  leaseMs: 60_000,
  maxAttempts: 3,
  backoffMs: 1000,
  maxBackoffMs: 30_000,
  timeoutMs: 60_000,
};

/**
 * What an engine gives the store to run a workflow's code with, for tests that
 * call the store by hand. Only knows the workflows it is given.
 */
export function advanceFor(definitions: WorkflowDefinition[]): AdvanceRun {
  return ({ workflow, runId, input, steps }) => {
    const definition = definitions.find((d) => d.name === workflow);
    if (!definition) throw new Error(`No code for workflow ${workflow}`);
    return advance({ run: definition.run, runId, input, steps });
  };
}

/** Advances runs of these workflows by hand until none is marked, as an idle worker would. */
export async function advanceAll(definitions: WorkflowDefinition[]) {
  const advanceRun = advanceFor(definitions);
  while (await store.advanceRun({ workflows: definitions, advance: advanceRun }));
}

const workers: ChildProcess[] = [];
const workerIds = new Map<ChildProcess, string>();

/** Recreates the test database from the Postgres store's schema.sql. */
async function resetDatabase() {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DATABASE}`);
  // Postgres looks first in a schema named after the user, and the local user
  // is named like the engine's schema. Without this, a query that left the
  // schema out would pass here and fail for any other user.
  await admin.query(`ALTER DATABASE ${TEST_DATABASE} SET search_path = public`);
  await admin.end();

  const test = new pg.Client({ connectionString: testDatabaseUrl });
  await test.connect();
  await test.query(readFileSync(SCHEMA, "utf8"));
  await test.end();
}

let relaying: Promise<void> | undefined;
let stopRelay = false;

/**
 * Hands the store's saved messages to the broker every few milliseconds, as an
 * orchestrator's relay does, but without the rest of an orchestrator: most
 * tests want nothing sweeping leases or firing schedules behind their back.
 */
async function relay() {
  while (!stopRelay) {
    await store.relayMessages({ publish: (message) => broker.publish(message) });
    await sleep(5);
  }
}

/**
 * Resets the database and starts this many workers. They are real separate
 * processes, so they compete the way they do in production. Messages are
 * relayed to them, and to workers a test runs itself, unless `relay` is false,
 * for a test that looks at what is left in the outbox.
 */
export async function startWorkers(count: number, { relay: relayed = true } = {}) {
  await resetDatabase();
  if (relayed) relaying = relay();
  for (let i = 1; i <= count; i++) {
    const worker = spawn(process.execPath, ["--import", "tsx", WORKER], {
      env: { ...process.env, WORKER_ID: `test-worker-${i}` },
      stdio: ["ignore", "ignore", "inherit"],
    });
    workers.push(worker);
    workerIds.set(worker, `test-worker-${i}`);
  }
}

/** Sends a signal to one worker process, found by its WORKER_ID. */
export function signalWorker(workerId: string, signal: NodeJS.Signals) {
  const worker = workers.find((w) => workerIds.get(w) === workerId);
  if (!worker) throw new Error(`No worker ${workerId}`);
  worker.kill(signal);
}

/** Shuts down the workers and the relay, and closes the broker and the database connection. */
export async function stopWorkers() {
  await Promise.all(
    workers.map(
      (worker) =>
        new Promise<void>((resolve) => {
          if (worker.exitCode !== null || worker.signalCode !== null) return resolve();
          worker.once("exit", () => resolve());
          worker.kill("SIGTERM");
        }),
    ),
  );
  workers.length = 0;
  stopRelay = true;
  await relaying;
  await broker.close();
  await store.close();
}

/** Waits until every run has succeeded or failed, and throws after the timeout. */
export async function waitForFinish(runIds: string[], timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await db
      .selectFrom("workflow_runs")
      .select("id")
      .where("id", "in", runIds)
      .where("status", "not in", FINISHED_RUN_STATUSES)
      .execute();
    if (open.length === 0) return;
    await sleep(50);
  }
  throw new Error("Runs did not finish in time");
}

/** How many deadlocks Postgres has detected in the test database so far. */
async function deadlockCount() {
  const { rows } = await sql<{ deadlocks: string }>`
    SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()
  `.execute(db);
  return Number(rows[0].deadlocks);
}

/**
 * Runs a race and asserts Postgres detected no deadlock during it. The counter
 * can lag a moment, so it is read again after a pause.
 */
export async function withoutDeadlocks(race: () => Promise<void>) {
  const before = await deadlockCount();
  await race();
  await sleep(1500);
  assert.equal(await deadlockCount(), before, "Postgres detected a deadlock");
}
