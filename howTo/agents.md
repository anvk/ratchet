# For AI agents

This page is for coding assistants and other programs reading these docs. It packs what you need to write correct code against ratchet into one page. Humans are welcome too.

## Machine-readable docs

| Address                                        | What it is                                 |
| ---------------------------------------------- | ------------------------------------------ |
| `https://anvk.github.io/ratchet/llms.txt`      | An index of every page, with one line each |
| `https://anvk.github.io/ratchet/llms-full.txt` | Every page in one Markdown file            |
| Any page's address plus `.md`                  | That page as Markdown                      |

In the repository, the same pages are Markdown files in `howTo/`, and the code they show is in `howTo/samples/`, type-checked.

## What ratchet is

A workflow engine for TypeScript. Its state is kept by a store; the one it comes with uses Postgres. A workflow is an async function. The engine saves each step's result and replays the function from the top to carry on, so a run survives crashes, can wait without holding a process, and retries failed steps.

## Where things are in the repository

| Path                                            | What it is                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------------- |
| `workflowEngine/src/index.ts`                   | Everything the engine exports                                                           |
| `workflowEngine/src/workflowEngine.types.ts`    | Every public type, with the contract of each method in its comment. The source of truth |
| `workflowEngine/src/stores/postgres/schema.sql` | The tables, in the Postgres schema `ratchet`                                            |
| `workflowEngine/guarantees.md`                  | What the engine promises, and its limitations                                           |
| `workflowEngine/tests/`                         | One test per guarantee                                                                  |
| `demo/workflows/`                               | A working app: `engine.ts`, `api.ts`, `worker.ts`, `orchestrator.ts`                    |
| `howTo/`                                        | These pages                                                                             |

## Commands

```sh
pnpm install
pnpm db:up        # start Postgres in Docker
pnpm check        # typecheck, lint and format check
pnpm test         # all tests, against real Postgres
pnpm dev          # the demo: API, orchestrator, three workers, dashboard
pnpm howto        # these pages, locally
```

The engine's tests share one database, so run them one file at a time, as `pnpm test` does. Don't run test files in parallel.

## The API in one screen

```ts
import {
  closeOnSignals,
  createWorkflowEngine,
  defineWorkflow,
  NonRetryableError,
  StepFailedError,
} from "@ratchet/engine";
import { createPostgresMessageBroker } from "@ratchet/engine/messageBrokers/postgres";
import { createPostgresStore } from "@ratchet/engine/postgres";

const order = defineWorkflow<{ orderId: string }>({
  name: "order",
  version: "1",
  concurrency: { key: (input) => input.orderId, limit: 1 }, // optional
  async run(ctx) {
    const charge = await ctx.step(
      "charge",
      (step) => chargeCard({ orderId: ctx.input.orderId, key: step.idempotencyKey }),
      { maxAttempts: 5, backoffMs: 2000, timeoutMs: 10_000, leaseMs: 30_000 },
    );
    await ctx.sleep("cool-down", 60_000);
    const approval = await ctx.waitForSignal<{ ok: boolean }>("approval", {
      timeoutMs: 86_400_000,
    });
    if (approval === null) return { status: "expired" };
    return { status: "done", charge };
  },
});

const engine = createWorkflowEngine({
  workflows: [order],
  store: createPostgresStore(), // reads DATABASE_URL
  messageBroker: createPostgresMessageBroker(),
  settings: { timeoutMs: 60_000 }, // timeoutMs is required
});

// Whatever starts and manages runs:
const runId = await engine.startRun({
  workflow: "order",
  input: { orderId: "o1" },
  idempotencyKey: "o1",
});
await engine.getRun(runId); // Run | null
await engine.sendSignal({ runId, name: "approval", payload: { ok: true } }); // boolean
await engine.cancelRun(runId); // boolean
await engine.redriveRun(runId); // boolean
await engine.schedules.create({ workflow: "order", name: "nightly", cron: "0 2 * * *", input: {} });
// also: schedules.update, pause, resume, delete, list

// A worker process:
closeOnSignals(engine);
await engine.runWorker();
await engine.close();

// The orchestrator process: the same, with engine.runOrchestrator().
```

## Rules for a workflow's function

Breaking these produces runs that fail or, worse, behave differently on replay.

1. Only `await` things that `ctx` returned: `ctx.step`, `ctx.sleep`, `ctx.waitForSignal`, and `Promise.all` over them.
2. No `Date.now()`, `Math.random()`, `fetch`, file or database access outside a step. Put them inside `ctx.step`.
3. Every name passed to `ctx.step`, `ctx.sleep` and `ctx.waitForSignal` is used once in a run. In a loop, put the counter in the name.
4. Don't use `Promise.race`, `Promise.any` or `setTimeout` in a workflow function.
5. Change `version` when you rename or remove a step, or add one anywhere but the end. A run in progress must be able to ask again for everything it has saved. See [Change a workflow](./change-a-workflow).
6. A step's return value must survive `JSON.stringify`: no `Date`, `Map`, `undefined` or class instances.

## Rules for a step's function

1. It can run more than once. Pass `step.idempotencyKey` to every call with a side effect.
2. Throw `NonRetryableError` for a failure that trying again won't fix.
3. Pass `step.abortSignal` to long requests, so a time limit or a cancel stops them.
4. Don't block the process for longer than the step's `leaseMs`.

## Things that return `false` and things that throw

- `cancelRun`, `redriveRun`, `sendSignal` and the schedule methods return `false` when the call doesn't apply: no such run, already finished, name taken. Nothing changes.
- `startRun` and the schedule methods throw `UnknownWorkflowError` for a workflow the engine doesn't have.
- The schedule methods throw `InvalidScheduleError` for a request that could never be a schedule.
- Inside a workflow, a step that failed for good throws `StepFailedError`, with `step` and `reason`.

## Common mistakes

| Mistake                                         | What to do                                                           |
| ----------------------------------------------- | -------------------------------------------------------------------- |
| Calling `engine.runWorker()` in the API process | Workers and the orchestrator are their own processes                 |
| No orchestrator running                         | One must always run, or nothing is recovered or scheduled            |
| `waitForSignal` without `timeoutMs`             | It is required                                                       |
| Expecting `startRun` to return the run's output | It returns the id. Read the run with `getRun`                        |
| Waiting for the same signal name twice          | Use a different name for each wait, and send under that name         |
| Using a sleep as a time limit on a step         | Use the step's `timeoutMs`                                           |
| Starting a child workflow and awaiting it       | Not supported. Call `engine.startRun` inside a step and don't wait   |
| A workflow file that imports the engine's file  | Keep workflows in files of their own. The engine's file imports them |
| Querying `public.workflow_runs`                 | The tables are in the schema `ratchet`                               |

## Where to read more

- [How ratchet works](./how-ratchet-works): the concepts.
- [Workflows and steps](./guides/workflows), [Retries](./guides/retries), [Leases and time limits](./guides/leases), [Sleeps](./guides/sleeps), [Signals](./guides/signals), [Concurrency groups](./guides/concurrency).
- [Start and read runs](./guides/runs), [Cancel and resume](./guides/cancel), [Schedules](./guides/schedules), [Delete old runs](./guides/retention).
- [Deploy](./deploy), [Change a workflow that has runs in progress](./change-a-workflow) and [Settings](./reference/settings).
- [Replace the store](./extend/store) and [Replace the message broker](./extend/message-broker).
- [Guarantees and limitations](./reference/guarantees).
