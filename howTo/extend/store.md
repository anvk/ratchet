# Replace the store

The engine doesn't talk to Postgres. It talks to a **store**: an object with twenty methods, described by the `WorkflowStore` interface. The Postgres store is one implementation. This page is about writing another, for a different database.

::: warning This is real work
The Postgres store is about 1,800 lines, and most of the engine's promises are kept inside it: that two workers never get the same step, that a step's result and the run's next move are saved together, that a schedule starts one run per tick. A new store has to keep every one of them.
:::

## What a store is

Everything the engine remembers goes through the store: runs, their steps, signals, schedules, and the messages waiting to be sent to workers. The engine itself keeps nothing in memory between calls. So a store decides where state lives and, more importantly, **what happens when two processes act at the same moment**.

## The methods

<<< @/samples/extend/storeSkeleton.ts

Each method's exact contract is in the comments of `WorkflowStore`, in `workflowEngine/src/workflowEngine.types.ts`. Read those first: they say what each method must do, what it returns, and what must never happen.

## What your database must be able to do

| Need                                       | Why                                                                                            | In Postgres                            |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------- |
| Transactions over several records          | Every method saves a state change and its events together, or not at all                       | A transaction                          |
| A lock on one run                          | A run's code is run by one process at a time, so two steps finishing at once are seen in order | `SELECT … FOR UPDATE` on the run's row |
| Take one waiting item, skipping taken ones | Two workers asking at the same moment must get different steps, without waiting for each other | `FOR UPDATE SKIP LOCKED`               |
| A unique constraint                        | A repeated idempotency key starts one run, and a schedule starts one run per tick              | `UNIQUE`                               |
| One clock                                  | Leases, retries, sleeps and schedules are timed by the store, never by a process's own clock   | `now()`                                |
| A lock on a name that has no record        | A concurrency group's slots are counted and given away under one lock                          | An advisory lock                       |

A database without real transactions can't be a store.

## The rules that matter most

1. **Every method is atomic.** If it fails halfway, nothing has changed.
2. **The store never decides what a run does next.** It hands everything the run has saved to the `advance` function it is given, and acts on the answer: make these steps claimable, save this sleep, finish the run.
3. **A run is only advanced under its lock.**
4. **A step belongs to one worker at a time.** A claim is proved by the worker's id and the attempt number. A result from a claim that no longer matches is refused, and the method says so in what it returns.
5. **A message is saved with the change it is about.** A change that leaves work for a worker saves a `work_ready` message in the same transaction. `relayMessages` hands those to the message broker later. That is what makes a message impossible to lose.
6. **Time comes from the store.**

## A good order to build it in

1. `startRun`, `getRun`, `advanceRun`, `claimStep`, `completeStep`. With these, a workflow of plain steps runs start to finish.
2. `failStep`: retries, backoff and failing for good.
3. `extendLease` and `sweepExpiredLeases`: recovery from a dead worker.
4. `relayMessages`: so workers hear of work without waiting 30 seconds.
5. Sleeps and signals, inside `advanceRun`, plus `sendSignal`.
6. `cancelRun` and `redriveRun`.
7. Concurrency groups, inside `startRun` and wherever a run finishes.
8. The schedule methods and `fireDueSchedules`.
9. `deleteFinishedRuns`.

## Use it

Pass your store where the Postgres one went:

```ts
import { createWorkflowEngine } from "@ratchet/engine";
import { createMyStore } from "./myStore.ts";

export const engine = createWorkflowEngine({
  workflows,
  store: createMyStore(),
  messageBroker,
  settings: { timeoutMs: 60_000 },
});
```

Nothing else changes: workflows, workers and the orchestrator are the same.

## Check it

- [Guarantees](../reference/guarantees) is the checklist. Each line is something the store, the engine or both must keep.
- The engine's own tests, in `workflowEngine/tests/`, show how each guarantee is tested. Many of them read the Postgres tables directly to check what was saved, so they are a model to copy from, not a suite you can point at another store.
- Test with real, separate processes and kill them mid-step. Most store bugs only show when two things happen at once.

## Watch out for

- **A store that is almost right loses work quietly.** A step run twice or a run that never wakes is easy to miss in a test with one worker.
- **The Postgres store connects to `DATABASE_URL` when its module is imported.** A process that uses your store shouldn't import `@ratchet/engine/postgres`.
- **The message broker is a separate choice.** A new store can keep the Postgres message broker, or the other way round. See [Replace the message broker](./message-broker).
