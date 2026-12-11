# How ratchet works

The ideas you need before writing a workflow, each in a few lines.

::: tip Want to run something first?
Go to the [Quickstart](./quickstart) and come back here afterwards.
:::

## What is ratchet?

ratchet is a workflow engine for TypeScript that keeps its state in Postgres. You write a workflow as an ordinary async function. The engine saves the result of each piece of work the function does, so the function can stop at any point and carry on later, on any machine, from where it was.

That gives a workflow three things a plain function doesn't have:

- **It survives a crash.** A process can die halfway through. Nothing that finished is done again.
- **It can wait.** For a minute, a week, or for a person to press a button, without holding a process or a connection.
- **It recovers from failures.** A piece of work that throws is tried again, and one whose machine disappeared is given to another.

## Concepts

### Workflow

An async function, given a name and a version with `defineWorkflow`. It decides what happens and in what order, using plain code: `if`, loops, `try` and `catch`.

### Step

One named piece of work inside a workflow, such as charging a card or sending an email. A workflow asks for a step with `ctx.step(name, fn)`. The engine runs `fn`, saves what it returned, and never runs it again once it has succeeded.

A step is where everything that touches the outside world goes: requests, the clock, random numbers.

### Run

One execution of a workflow, started with `engine.startRun`. It has an id, an input, a status and, when it finishes, an output. A run is `queued`, then `running`, then `succeeded`, `failed` or `cancelled`.

### Replay

How a workflow carries on after stopping. The engine runs the function again **from the top**, handing back the results it has saved. Steps that have finished return at once without running, so the function goes straight to the first thing it doesn't have yet.

This is why a workflow's function must take the same path every time it is given the same results. See [Workflows and steps](./guides/workflows).

### Worker

A process that runs your code: the workflow's function, to see what it asks for next, and the steps it asks for. You run as many as you need. Two workers never get the same step.

### Orchestrator

A process that runs none of your code. It tells workers when there is work, gives a step to another worker when its own worker stops answering, starts scheduled runs, and deletes old runs. One must always be running.

### Store

Where everything is saved: runs, steps, signals, schedules. The engine ships with a Postgres store, and talks to it only through an interface, so [another database can take its place](./extend/store).

### Message broker

How the orchestrator tells workers "there is work". The engine ships with one built on Postgres `LISTEN`/`NOTIFY`. It can also [be replaced](./extend/message-broker).

### Lease

A step belongs to the worker that took it for a limited time. While the step runs, the worker keeps renewing that time with a **heartbeat**. If the heartbeats stop, the lease runs out and the step goes to another worker. See [Leases and time limits](./guides/leases).

### Sleep, signal, schedule

- A **sleep** makes a run wait for an amount of time. See [Sleeps](./guides/sleeps).
- A **signal** is a message you send to a run that is waiting for it, such as an approval. See [Signals](./guides/signals).
- A **schedule** starts runs by the clock. See [Schedules](./guides/schedules).

## How the pieces fit

```
   your API ── startRun ──▶ ┌──────────┐ ◀── claims steps, saves results ── workers
                            │ Postgres │
   orchestrator ──────────▶ └──────────┘
   recovers lost steps, starts scheduled runs,
   and tells workers there is work
```

The processes share nothing but the database. Any of them can stop and start again without losing a run.

## Go deeper

- [The engine, part by part](./reference/walkthrough): a long walkthrough of every mechanism, with the tables and the SQL ideas behind them.
- [Guarantees and limitations](./reference/guarantees): what the engine promises, and what it doesn't handle.
