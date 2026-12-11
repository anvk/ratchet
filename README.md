# ratchet

A workflow engine for TypeScript and Postgres. You write a workflow as an async
function. The engine saves each step's result, retries a step that fails, and
carries on after a crash.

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

- **Steps that survive a crash.** Each step's result is saved in Postgres. If a
  worker dies, another worker takes the step over.
- **Retries** with a wait that doubles, a time limit for each attempt, and
  errors that mean "don't try again".
- **Sleeps and signals.** A run can wait for a time or for a message from
  outside, for seconds or for weeks, without holding a worker.
- **Concurrency groups,** so that runs which mustn't overlap take turns.
- **Schedules,** to start a workflow by the clock.
- **Cancel and resume,** and starting a run only once however often the
  request is repeated.
- **Replaceable parts.** The database and the message broker sit behind two
  interfaces. Postgres is the one implementation of each.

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
| [Replace Postgres](https://anvk.github.io/ratchet/extend/store)       | Use another database, or another message broker                |
| [Settings](https://anvk.github.io/ratchet/reference/settings)         | Every setting and its default                                  |
| [Guarantees](https://anvk.github.io/ratchet/reference/guarantees)     | What the engine promises, and what it doesn't handle           |

To read the pages locally, run `pnpm howto` and open
<http://localhost:5190/ratchet/>.

**If you are an AI agent or a coding assistant,** read
[`howTo/agents.md`](howTo/agents.md) first. It is one page with the API, the
rules a workflow must keep, and the common mistakes. The site also serves
`llms.txt`, `llms-full.txt` and a Markdown copy of every page.

## In this repository

| Path              | What's there                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| `workflowEngine/` | The engine. Its tables are defined in [`schema.sql`](workflowEngine/src/stores/postgres/schema.sql) |
| `howTo/`          | The documentation pages, and the runnable code they show in `samples/`                              |
| `docs/`           | A part-by-part walkthrough of the engine's code                                                     |
| `demo/`           | Example workflows, an HTTP API and a dashboard, all built on the engine                             |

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
