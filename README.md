# ratchet

## Run the demo

You need Node 22 or newer, pnpm 12 and a Docker runtime such as OrbStack.

```sh
cp .env.example .env
pnpm install
pnpm dev
```

`pnpm dev` starts the demo: Postgres, the API, the orchestrator, three workers
and the dashboard. Open the demo's dashboard at <http://localhost:5173>, pick a
workflow and press **Start run**.

The how-to pages are at <https://anvk.github.io/ratchet/>: a quickstart, a
guide for each thing a workflow can do, deploying, and replacing Postgres or
the message broker. To read them locally, run `pnpm howto` and open
<http://localhost:5190/ratchet/>.

**If you are an AI agent or a coding assistant,** read
[`howTo/agents.md`](howTo/agents.md) first. It is one page with the API, the
rules a workflow must keep, and the common mistakes. The site also serves
`llms.txt`, `llms-full.txt` and a Markdown copy of every page.

```sh
pnpm test        # engine tests against real Postgres and worker processes
pnpm typecheck   # TypeScript 7
pnpm lint        # oxlint, including type-aware rules such as no-floating-promises
pnpm format      # Prettier
pnpm check       # typecheck, lint and format check together
pnpm db:reset    # delete all local data and reapply the schema
pnpm db:types    # regenerate workflowEngine/src/stores/postgres/db/schema.gen.ts from the database
```

The example workflows are fake. No real money or payment provider is involved.

## Layout

The engine is one package. Everything in `demo/` is built on it, to show it
running; none of it is needed to use the engine.

**The engine**

| Path              | What's there                                                                                                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workflowEngine/` | Replaying workflow functions, workers, the orchestrator, leases, retries, the registry, and the `WorkflowStore` and `MessageBroker` interfaces, with Postgres in `src/stores/postgres/` and `src/messageBrokers/postgres/`. What it promises is in `guarantees.md` |
| `docs/`           | `how-the-engine-works.md`, a walkthrough of how the engine works, for newcomers. `old/` holds its earlier versions                                                                                                                                                 |
| `howTo/`          | The how-to pages, built into a static site, and the runnable code they show in `samples/`                                                                                                                                                                          |

**Demo only**

| Path              | What's there                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `demo/workflows/` | Fake payment, greeting and expense workflows, and the processes that run them (`api.ts`, `worker.ts`, `orchestrator.ts`) |
| `demo/api/`       | HTTP API for the dashboard. Reads the engine's tables directly and makes every change through the engine                 |
| `demo/client/`    | The dashboard: runs list, live step diagram and event log, driven only by the HTTP API                                   |

## Use the engine

### Define a workflow

A workflow is code: an async function that asks for **steps** and returns the
run's output. A step is a named piece of work, such as a call to another
service. The engine saves each step's result, so a step that has finished
never runs again, retries a step that throws, and gives a step to another
worker if its worker dies.

```ts
// stockReport.ts
import { defineWorkflow, StepFailedError } from "@ratchet/engine";

export interface StockReportInput {
  ticker: string;
}

export default defineWorkflow<StockReportInput>({
  name: "stock-report",
  version: "1",
  async run(ctx) {
    const { ticker } = ctx.input;

    // A flaky source gets more tries than the default three.
    const prices = await ctx.step("fetch-prices", () => fetchPrices(ticker), { maxAttempts: 5 });

    // Ordinary code decides what happens next.
    if (prices.length === 0) return { ticker, report: null };

    try {
      const report = await ctx.step("write-report", (step) =>
        writeReport({ ticker, prices, key: step.idempotencyKey }),
      );
      return { ticker, report };
    } catch (err) {
      if (!(err instanceof StepFailedError)) throw err;
      await ctx.step("tell-analyst", () => notifyAnalyst({ ticker, problem: err.message }));
      return { ticker, report: null };
    }
  },
});
```

`ctx.step(name, fn, options)` asks for a step and waits for its result.

- **`fn`** does the work. It gets the step's `attempt`, an `idempotencyKey`
  that is the same on every attempt, and an `abortSignal` that fires when the
  result won't be used.
- **`options`** are the step's own `leaseMs`, `maxAttempts`, `backoffMs` and
  `timeoutMs`. Each falls back to the engine's setting.
- **A step that throws is tried again,** after a wait that doubles each time,
  until it has used its `maxAttempts`. Throw a `NonRetryableError` for a
  decision that asking again won't change, such as a declined payment: the
  step then fails at once.
- **A step can run more than once.** A retry, or a worker that stopped sending
  heartbeats, runs the step again as the next attempt. So a step must be safe
  to repeat: pass its `idempotencyKey` to anything with side effects.
- **A step that fails for good throws** a `StepFailedError` where the workflow
  asked for it, with a `reason`. Catch it to carry on, for example to undo
  earlier steps. If you don't, the run fails for the step's reason.
- **Steps asked for together are all ready at once.** Asking for several
  without waiting in between, as in `Promise.all`, lets different workers take
  them at the same time.

**How it runs.** The engine runs the function again from the top each time one
of its steps finishes, handing back the results it has saved. A step whose
result is saved doesn't run again, so the function goes straight to the first
thing it doesn't have yet. No worker is held while a run waits: any worker can
pick it up, and a run survives every worker restarting. A run lasts exactly as
long as the function: when it returns or throws, the run is over.

**The rules that follow from that.** The function must do the same thing every
time it is run with the same saved results:

1. Only `await` what `ctx` gives you. No timers or requests outside a step.
2. Put anything that can differ between two runs inside a step: the clock,
   random numbers, anything read from outside.
3. Use each step name once in a run. In a loop, put the counter in the name.
4. Change `version` when you change the function in a way that runs already in
   progress couldn't carry on with: a step renamed, removed or asked for in a
   different order. A run belongs to the version it started on, and only
   workers with that version work on it. The engine can't see inside the
   function, so `version` is the only thing that makes a new version.

Where the engine can tell a rule was broken, the run fails with
`nondeterministic` or `workflow_error`; it never quietly does something else.

### Create the engine

An engine pairs your workflows with a store, which keeps their state in
Postgres, and a message broker, which tells workers when there is work. Put it in one module that every process imports, so they all agree
on the workflows and settings:

```ts
// engine.ts
import { createWorkflowEngine } from "@ratchet/engine";
import { createPostgresMessageBroker } from "@ratchet/engine/messageBrokers/postgres";
import { createPostgresStore } from "@ratchet/engine/postgres";
import stockReport from "./stockReport.ts";

export const engine = createWorkflowEngine({
  workflows: [stockReport],
  store: createPostgresStore(), // connects to DATABASE_URL
  messageBroker: createPostgresMessageBroker(), // Postgres LISTEN/NOTIFY, on the same database
  // timeoutMs, how long one attempt of a step may take, is required. The
  // rest are optional; see WorkflowEngineSettings.
  settings: { timeoutMs: 60_000 },
});
```

### Run three kinds of process

They only share the database, so each can run as its own process or
container.

**Whatever starts runs**, such as your API. `startRun` only records the run
and returns its id. Workers do the work: this
process never runs your workflow's code.

```ts
// api.ts
import { engine } from "./engine.ts";

const runId = await engine.startRun({ workflow: "stock-report", input: { ticker: "AAPL" } });
```

Give `startRun` an `idempotencyKey` and a repeated request starts nothing: it
returns the first run's id.

**Workers** run your code, until they're told to stop: the workflow's
function, to see what it asks for next, and the steps it asks for. Run as many
as you need; two never get the same step. An idle worker waits until the
orchestrator tells it there is work.

```ts
// worker.ts
import { closeOnSignals } from "@ratchet/engine";
import { engine } from "./engine.ts";

closeOnSignals(engine); // SIGTERM: stop claiming, finish running steps, then exit
await engine.runWorker();
await engine.close();
```

**One orchestrator**, which must be running: it is the only process that
tells workers there is work, recovers lost steps and starts scheduled runs. It gives a step to another
worker when its worker stops sending heartbeats, for example because it
crashed, and fails a step that has lost its worker on every attempt it had.

```ts
// orchestrator.ts
import { closeOnSignals } from "@ratchet/engine";
import { engine } from "./engine.ts";

closeOnSignals(engine);
await engine.runOrchestrator();
await engine.close();
```

### Running in containers

- Build all three from one image and choose the entry file with the command, so
  every process runs the same code.
- Each worker needs a unique id. It defaults to `hostname-pid`, which is
  unique as long as each container has its own hostname, or pass
  `runWorker({ workerId })`.
- Keep `closeTimeoutMs` below the time your platform waits between SIGTERM and
  killing the process, so a worker can finish the step it is on. A worker
  killed mid-step loses nothing: the orchestrator gives the step to another
  worker once its lease expires.
- A second orchestrator is safe: a lease is swept once and a message relayed
  once, whichever of them gets there first.
- Each process keeps up to 12 Postgres connections: 10 for the store and 2 for
  the message broker. Keep processes × 12 under Postgres's `max_connections`.
- A worker's message broker needs a direct connection to Postgres, not one
  through a pooler that hands out connections per transaction.

The `demo/workflows/` folder is a working example of this setup, with the
dashboard on top.

## Data model

The engine's tables and types live in a Postgres schema of their own, named
`ratchet`, so they can share a database with tables of any name.

| Table           | Holds                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------- |
| `workflows`     | One row per version of a workflow, with its `version`                                        |
| `schedules`     | One row per schedule: a workflow to start by the clock                                       |
| `workflow_runs` | One row each time a workflow is started, with the version it started on                      |
| `step_runs`     | Each step, sleep or wait a run has asked for, and how it went; workers claim steps from here |
| `signals`       | Signals sent to a run that it hasn't taken                                                   |
| `events`        | Append-only history of every state change                                                    |
| `outbox`        | Messages waiting to be sent to workers                                                       |

The full definition is in
[`workflowEngine/src/stores/postgres/schema.sql`](workflowEngine/src/stores/postgres/schema.sql). TypeScript types
are generated from the live database with `kysely-codegen`, so after changing
the schema run `pnpm db:reset` and then `pnpm db:types`.

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
