# Deploy

What to run, how many of each, and how to release changes without losing a run.

## What you deploy

| Piece                | How many            | What it does                                                                               |
| -------------------- | ------------------- | ------------------------------------------------------------------------------------------ |
| The store            | One database        | Holds every run, step, signal and schedule. Postgres, with the store the engine comes with |
| Orchestrator         | One or more         | Tells workers there is work, recovers lost steps, starts scheduled runs                    |
| Workers              | As many as you need | Run your workflows' code                                                                   |
| Whatever starts runs | Your API, a script  | Calls `engine.startRun`, `sendSignal` and the rest. Runs none of your workflow code        |

The processes share nothing but the store and the message broker. Each can run on its own machine or in its own container, and any of them can restart without losing a run.

## 1. Set up the database

This page uses the Postgres store and message broker that come with the engine. They need Postgres, and one environment variable in every process:

```sh
DATABASE_URL=postgres://user:password@host:5432/database
```

Create the tables once, by applying the engine's schema file:

```sh
psql "$DATABASE_URL" -f workflowEngine/src/stores/postgres/schema.sql
```

It creates a Postgres schema named `ratchet` and puts every table and type in it, so the engine can share a database with your own tables whatever they are called. The user that applies the file needs permission to create a schema.

## 2. Create the engine in one file

Every process imports the same file, so they all agree on the workflows and the settings:

<<< @/samples/engine.ts#settings

Only `timeoutMs` is required. The rest are shown with their defaults, except `retentionMs`, which is off unless you set it. Every setting is explained in the [settings reference](./reference/settings).

## 3. Give each process an entry file

**A worker:**

<<< @/samples/firstWorkflow/worker.ts

**The orchestrator:**

<<< @/samples/firstWorkflow/orchestrator.ts

**Whatever starts runs** imports the engine and calls it. It needs no entry file of its own:

```ts
import { engine } from "./engine.ts";

const runId = await engine.startRun({ workflow: "order", input: { orderId } });
```

Build all of them from one image, and choose the entry file with the command. Then every process runs the same code.

## How many of each

### Workers

A worker runs one step at a time. To run more steps at once, run more workers. Two workers never get the same step, so adding and removing workers is always safe.

Each worker needs a unique id. It defaults to `hostname-pid`, which is unique as long as each container has its own hostname. Otherwise pass one:

```ts
await engine.runWorker({ workerId: process.env.WORKER_ID });
```

### Orchestrators

One is enough. A second is safe, and it happens for a moment in every rolling deploy: a lost step is recovered once, a message is passed on once, and a schedule starts one run per tick, whichever orchestrator gets there first.

::: warning Something must always be running the orchestrator
Without one, no lost step is recovered, no schedule fires, and no old run is deleted. Workers still find work, but only on their own look every 30 seconds, so everything is late.
:::

## Database connections

Each process keeps up to **12** Postgres connections: 10 for the store and 2 for the message broker. Keep the number of processes times 12 under Postgres's `max_connections`.

The message broker listens with `LISTEN`, which needs a **direct** connection. A pooler that hands out connections per transaction can't deliver notifications. If your processes must go through such a pooler, [use a different message broker](./extend/message-broker).

## Stopping a process

`closeOnSignals(engine)` handles `SIGTERM` and `SIGINT`:

1. On the first signal, a worker stops taking new steps and finishes the one it is on.
2. It waits for that step for up to `closeTimeoutMs`, 30 seconds by default, then closes its connections and exits.
3. A second signal, a second or more after the first, closes at once without waiting.

Keep `closeTimeoutMs` below the time your platform waits between asking a process to stop and killing it. Then a worker has time to finish its step.

A worker that is killed mid-step loses nothing. The step's lease runs out, and the orchestrator gives it to another worker. See [Leases and time limits](./guides/leases).

## Releasing a new version

Ask one question about each change to a workflow: **could a run that is halfway through carry on with the new code?**

- **Yes,** such as a bug fixed inside a step: leave `version` alone and deploy as usual.
- **No,** such as a step renamed or removed: change the workflow's `version`. Old runs then stay with workers that have the old code, and new runs go to workers with the new code, so both kinds of worker must run until the old runs have finished.

Which changes are safe, the order to deploy in, and how to tell when the old workers can go are in [Change a workflow that has runs in progress](./change-a-workflow).

## Upgrading the engine's tables

The engine has no migration tool. `schema.sql` is the full definition for a new database. Bringing an existing database in line with a newer `schema.sql` is done by hand.

## A checklist

- [ ] `schema.sql` is applied, and `DATABASE_URL` is set in every process.
- [ ] One orchestrator is always running.
- [ ] Workers have unique ids.
- [ ] `closeTimeoutMs` is below your platform's kill time.
- [ ] Processes times 12 is under `max_connections`.
- [ ] The message broker's connection doesn't go through a per-transaction pooler.
- [ ] Every step with a side effect passes on its `idempotencyKey`.
- [ ] `retentionMs` is set, or you have decided to keep every run.

## The demo is a working example

`demo/workflows/` in the repository is this setup: one `engine.ts`, and `api.ts`, `worker.ts` and `orchestrator.ts` as the three entry files.
