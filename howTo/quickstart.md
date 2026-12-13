# Quickstart

You will write a small workflow, run it with one worker and one orchestrator, and read its result back. It takes about ten minutes.

The finished code is in [`howTo/samples/firstWorkflow/`](https://github.com/anvk/ratchet/tree/main/howTo/samples/firstWorkflow), and the commands below run it from there.

## Before you start

The quickstart uses the Postgres store and message broker that come with the engine. So you need Postgres running, with the engine's tables in it. From the repository's root:

```sh
cp .env.example .env
pnpm install
pnpm db:up
```

## 1. Write the workflow

A workflow is an async function. It asks for **steps**, one piece of work at a time, and what it returns is the run's output.

<<< @/samples/firstWorkflow/welcome.ts

This one has two steps:

- **`write-greeting`** builds the text.
- **`send-greeting`** stands in for sending it. It throws on its first attempt, so you can see the engine try it again.

The engine saves each step's result. A step that has finished never runs again, even if every process restarts halfway through the run.

## 2. Create the engine

An engine pairs your workflows with a store, which keeps their state, and a message broker, which tells workers when there is work. Every process imports this one file, so they all agree on the workflows and settings.

<<< @/samples/firstWorkflow/engine.ts

## 3. Run a worker

A worker runs your code: the workflow's function, to see what it asks for next, and the steps it asks for.

<<< @/samples/firstWorkflow/worker.ts

Start it in a terminal and leave it running:

```sh
pnpm --filter @ratchet/how-to first:worker
```

## 4. Run the orchestrator

The orchestrator tells workers there is work. It also gives a step to another worker when its own worker stops answering. One must always be running.

<<< @/samples/firstWorkflow/orchestrator.ts

Start it in a second terminal:

```sh
pnpm --filter @ratchet/how-to first:orchestrator
```

## 5. Start a run

`startRun` only records the run and returns its id. It doesn't run your code: the worker does. `getRun` reads the run back, with its steps.

<<< @/samples/firstWorkflow/start.ts

Run it in a third terminal:

```sh
pnpm --filter @ratchet/how-to first:start Grace
```

After a second or two it prints:

```
Started run 0f6297c3-3897-4c89-90d4-f4255dc5ef01
The run succeeded: { sentAt: '2026-12-08T03:14:21.037Z', greeting: 'Hello, Grace!' }
  write-greeting: succeeded on attempt 1
  send-greeting: succeeded on attempt 2
```

And the worker's terminal shows the retry:

```
write-greeting succeeded
send-greeting attempt 1 failed: The mail server didn't answer (retrying in 1145ms)
Hello, Grace!
send-greeting succeeded
```

## What just happened

1. `startRun` saved a run in the store.
2. The orchestrator told the worker there was work.
3. The worker ran your function. It asked for `write-greeting`, so the worker ran that step and saved its result.
4. The worker ran your function again from the top. This time `write-greeting` came back from what was saved, and the function went on to ask for `send-greeting`.
5. `send-greeting` threw, so the engine waited about a second and tried it again. `write-greeting` did not run a second time.
6. The function returned, and what it returned became the run's output.

Running the function again from the top is how a run survives a crash: everything it needs is in the store, not in a process's memory.

## Try this

- **Stop the worker** with Ctrl+C, start a run, then start the worker again. The run waits in the store and finishes once a worker is back.
- **Start a second worker** in another terminal and start several runs. The two workers share the steps, and no step is taken twice.

## Next

- [How ratchet works](./how-ratchet-works): the ideas behind what you just ran.
- [Workflows and steps](./guides/workflows): the rules a workflow's code must keep.
- [Retries](./guides/retries), [signals](./guides/signals) and [schedules](./guides/schedules): what else a workflow can do.
- [Deploy](./deploy): running this for real.
