# Run the demo

The demo is three fake workflows, the processes that run them and a dashboard to watch them in. Nothing in it touches real money or a real service.

## What you need

- Node 22 or newer
- pnpm 12
- A Docker runtime, for Postgres

## Start it

From the repository's root:

```sh
cp .env.example .env
pnpm install
pnpm dev
```

`pnpm dev` starts everything in one terminal:

| Process       | What it does                                                            |
| ------------- | ----------------------------------------------------------------------- |
| Postgres      | Holds every run, step and message                                       |
| API           | Starts runs and serves the dashboard's data                             |
| Orchestrator  | Tells workers there is work, recovers lost steps, starts scheduled runs |
| Three workers | Run the workflows' code                                                 |
| Dashboard     | Shows runs as they happen                                               |

Open the dashboard at <http://localhost:5173>.

## Start a run

1. Pick the workflow **Process a payment**.
2. Pick the preset **Payment clears**.
3. Press **Start run**.

The run appears in the list. Open it to see its steps as a diagram, which worker took each one, and the list of events underneath.

## Things to try

Each preset shows one thing the engine does.

| Preset                                    | What you see                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| Flaky sanctions vendor                    | A step fails twice and is tried again, with a longer wait each time      |
| Sanctions vendor hangs                    | A step that gets no answer is cut off at its time limit, then retried    |
| Sanctions vendor down for 30 seconds      | A step uses up its attempts and the run fails. Resume the run afterwards |
| Risk check overloads its worker           | A worker stops answering, and its step goes to another worker            |
| Payments from one account (one at a time) | Start a few: each waits for the one before it                            |
| Wait 2 minutes for approval (expense)     | A run waits, holding no worker, until you send it a signal               |
| Sleep a minute before paying (expense)    | A run sleeps, holding no worker, and carries on by itself                |

You can also stop a worker while it is on a step. The step's lease runs out, and the orchestrator gives the step to another worker.

## Next

[Write a workflow of your own](./first-workflow), in five small files.
