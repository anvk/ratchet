# ratchet

**Documentation: <https://anvk.github.io/ratchet/>**

```ts
import { defineWorkflow } from "@ratchet/engine";

export interface PaymentInput {
  from: string;
  to: string;
  amountCents: number;
}

export default defineWorkflow<PaymentInput>({
  name: "payment",
  version: "1",
  // Payments from one account take turns.
  concurrency: { key: (input) => `account:${input.from}`, limit: 1 },
  async run(ctx) {
    const payment = ctx.input;

    // A step that throws is tried again. One that has finished never runs again.
    await ctx.step("validate-account", () => validateAccount(payment));

    // Neither check needs the other's answer, so two workers can run them
    // side by side.
    const [risk] = await Promise.all([
      ctx.step("score-risk", () => scoreRisk(payment)),
      // A flaky vendor gets more tries, and a time limit for each.
      ctx.step("screen-sanctions", () => screenSanctions(payment), {
        maxAttempts: 4,
        timeoutMs: 6_000,
      }),
    ]);

    // The key is the same on every attempt, so a retry can't post twice.
    await ctx.step("post-ledger", (step) => postLedger({ ...payment, key: step.idempotencyKey }));

    return { risk: risk.score };
  },
});
```

## What it does

- **Steps that survive a crash.** Each step's result is saved. If a worker
  dies, another worker takes the step over.
- **Retries** with a wait that doubles, a time limit for each attempt, and
  errors that mean "don't try again".
- **Sleeps and signals.** A run can wait for a time or for a message from
  outside, for seconds or for weeks, without holding a worker.
- **Concurrency groups,** so that runs which mustn't overlap take turns.
- **Schedules,** to start a workflow by the clock.
- **Cancel and resume,** and starting a run only once however often the
  request is repeated.
- **Replaceable parts.** The store and the message broker are interfaces. The
  engine comes with a Postgres implementation of each.

## Run it

An engine pairs your workflows with a **store**, which keeps their state, and
a **message broker**, which tells workers when there is work. Both are
interfaces. The engine comes with a Postgres implementation of each.

Put the engine in one file that every process imports, so they all agree on
the workflows and settings:

```ts
// engine.ts
import { createWorkflowEngine } from "@ratchet/engine";
import { createPostgresMessageBroker } from "@ratchet/engine/messageBrokers/postgres";
import { createPostgresStore } from "@ratchet/engine/postgres";
import payment from "./payment.ts";

export const engine = createWorkflowEngine({
  workflows: [payment],
  store: createPostgresStore(), // connects to DATABASE_URL
  messageBroker: createPostgresMessageBroker(),
  settings: { timeoutMs: 60_000 }, // how long one attempt of a step may take
});
```

Then run three kinds of process. They share only the store and the message
broker, so each can be its own process or container.

**Workers** run your code: the workflow's function and the steps it asks for.
Run as many as you need; two never get the same step.

```ts
// worker.ts
import { closeOnSignals } from "@ratchet/engine";
import { engine } from "./engine.ts";

closeOnSignals(engine); // SIGTERM: stop claiming, finish running steps, then exit
await engine.runWorker();
await engine.close();
```

**One orchestrator**, which must be running. It tells workers there is work,
gives a step to another worker when its own worker stops answering, and
starts scheduled runs.

```ts
// orchestrator.ts
import { closeOnSignals } from "@ratchet/engine";
import { engine } from "./engine.ts";

closeOnSignals(engine);
await engine.runOrchestrator();
await engine.close();
```

**Whatever starts runs**, such as your API. `startRun` only records the run
and returns its id. This process never runs your workflow's code.

```ts
// api.ts
import { engine } from "./engine.ts";

const runId = await engine.startRun({
  workflow: "payment",
  input: { from: "acc-1", to: "acc-2", amountCents: 12_500 },
  idempotencyKey: "order-8841", // a repeated request returns the first run's id
});
```

## Quick start

You need Node 22 or newer, pnpm 12 and a Docker runtime.

```sh
git clone https://github.com/anvk/ratchet.git
cd ratchet
cp .env.example .env
pnpm install
pnpm dev
```

`pnpm dev` starts the demo: Postgres, an API, the orchestrator, three workers
and a dashboard. Open <http://localhost:5173>, pick a workflow and press
**Start run**. The example workflows are fake: no real money or payment
provider is involved.

To write a workflow of your own, follow the
[quickstart](https://anvk.github.io/ratchet/quickstart). It takes about ten
minutes.

## Documentation

| Page                                                                  | What's there                                                   |
| --------------------------------------------------------------------- | -------------------------------------------------------------- |
| [Quickstart](https://anvk.github.io/ratchet/quickstart)               | Write a workflow, run it, and read its result back             |
| [How ratchet works](https://anvk.github.io/ratchet/how-ratchet-works) | The ideas: steps, replay, workers and the orchestrator         |
| [Guides](https://anvk.github.io/ratchet/guides/workflows)             | One page each for retries, leases, sleeps, signals, schedules… |
| [Deploy](https://anvk.github.io/ratchet/deploy)                       | Which processes to run, how many, and how to stop them         |
| [Change a workflow](https://anvk.github.io/ratchet/change-a-workflow) | What you can change while runs are in progress, and versions   |
| [Replace the parts](https://anvk.github.io/ratchet/extend/store)      | Write your own store or message broker                         |
| [Settings](https://anvk.github.io/ratchet/reference/settings)         | Every setting and its default                                  |
| [Guarantees](https://anvk.github.io/ratchet/reference/guarantees)     | What the engine promises, and what it doesn't handle           |

To read the pages locally, run `pnpm howto` and open
<http://localhost:5190/ratchet/>.

**If you are an AI agent or a coding assistant,** read
[`howTo/agents.md`](howTo/agents.md) first. It is one page with the API, the
rules a workflow must keep, and the common mistakes. The site also serves
`llms.txt`, `llms-full.txt` and a Markdown copy of every page.

## In this repository

| Path              | What's there                                                            |
| ----------------- | ----------------------------------------------------------------------- |
| `workflowEngine/` | The engine, and the Postgres store and message broker that come with it |
| `howTo/`          | The documentation pages, and the runnable code they show in `samples/`  |
| `docs/`           | A part-by-part walkthrough of the engine's code                         |
| `demo/`           | Example workflows, an HTTP API and a dashboard, all built on the engine |

## Development

```sh
pnpm test        # engine tests against real Postgres and worker processes
pnpm check       # typecheck, lint and format check together
pnpm format      # Prettier
pnpm db:reset    # delete all local data and reapply the schema
pnpm db:types    # regenerate the database types; run after db:reset when the schema changes
```

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
