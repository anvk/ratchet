# How the engine works (v2)

Here's the whole engine from the ground up, using one example throughout: the fake **payment** workflow.

---

## 1. The big idea

A **workflow** is a function that asks for **steps**, one piece of work at a time:

```
receive-payment → validate-account → score-risk → screen-sanctions → post-ledger
```

Running this by hand would be easy: call five functions in a row. The hard part is everything that can go wrong in real life:

- The process crashes halfway. Which steps already happened?
- You run 3 worker processes for speed. How do you stop two of them doing the same step?
- A step fails. What happens to the rest?
- You need to deploy. How do you stop without cutting a step off mid-way?

The engine's answer is simple: **keep all progress in the database, not in memory.** Workers are disposable. They read "what needs doing next" from Postgres, do it, and write the result back. If a worker dies, the progress it already saved is still there.

---

## 2. Writing a workflow

You describe a workflow with `defineWorkflow` (`demo/workflows/payment/workflow.ts`, shortened):

```ts
defineWorkflow({
  name: "payment",
  version: "1",
  async run(ctx) {
    const payment = await ctx.step("receive-payment", () => receivePayment(...));
    await ctx.step("validate-account", () =>
      validateAccount({ amountCents: payment.amountCents, ... }));
    const risk = await ctx.step("score-risk", () => scoreRisk(...));
    await ctx.step("screen-sanctions", () => screenSanctions(...));
    await ctx.step("post-ledger", () => postLedger({ ...payment, ... }));
    return { paymentId: payment.paymentId, risk: risk.score };
  },
});
```

`run` is ordinary code. It gets a `ctx` (the "context"):

- `ctx.input`: what the run was started with, such as `{ forceOutcome: "clear" }`;
- `ctx.step(name, fn, options)`: asks for a step, and waits for its result.

Whatever a step's function returns becomes the step's **output**, and `ctx.step` hands it back, which is how `validate-account` knows the amount from `receive-payment`. If the step's function throws, the step **fails**, and `ctx.step` throws too. Whatever `run` returns is the **run's output**.

Because it is code, it can do what code does: an `if` on a step's result, a loop that asks for one step per item, a `try`/`catch` around a step that might fail.

The engine knows nothing about payments. It only knows "a function that asks for named steps". That's why adding a workflow is just one new file plus one line in `demo/workflows/index.ts`.

---

## 3. Replay: how a function survives a crash

A normal function lives in one process's memory. If that process dies at `score-risk`, the function and everything it knew are gone. So the engine never keeps a workflow function waiting in memory. Instead it does this, every time a step finishes:

> **Run the function again from the top, handing back the results that are already saved.**

This is called **replay**, and it lives in `workflowEngine.replay.ts`. During a replay, `ctx.step` does one of three things:

| What is saved for this step | What `ctx.step` does                                                  |
| --------------------------- | --------------------------------------------------------------------- |
| It succeeded                | Hands back the saved output at once. The step's function isn't called |
| It failed                   | Throws a `StepFailedError` with the saved message                     |
| Nothing, or not finished    | Returns a promise that never settles: the function stops here         |

Take a payment whose first two steps are saved:

```
replay:
  ctx.step("receive-payment")   → saved, here is { amountCents: 5000, ... }
  ctx.step("validate-account")  → saved, here is { balanceCents: ... }
  ctx.step("score-risk")        → nothing saved. The function waits here, for ever.
```

The engine gives the function one turn of the event loop, then looks at what happened. Saved results come back instantly, so by then the function has either finished or is stuck on a step with no result. That gives one of three answers (`advance` in `workflowEngine.replay.ts`):

- **parked**: it is waiting for steps. Here: "I need `score-risk`".
- **completed**: it returned. The run is done.
- **failed**: it threw. The run has failed.

Replay never runs a step. It only finds out what the function wants next. The stuck function is simply thrown away, and a fresh one is started next time.

**The rule this puts on your code.** The function must take the same path every time it is given the same saved results. So it may only `await` what `ctx` gives it, and anything that can differ between two runs (the clock, a random number, a request) belongs inside a step, where the result is saved. The engine checks what it can: if the function doesn't ask again for a step the run already has, or is waiting on something that isn't a step, the run fails and says so.

---

## 4. The tables

The schema (`workflowEngine/src/stores/postgres/schema.sql`) has four tables:

| Table           | Holds                                                                              |
| --------------- | ---------------------------------------------------------------------------------- |
| `workflows`     | One row per version of a workflow: its name and `version`                          |
| `workflow_runs` | One row each time someone starts a workflow                                        |
| `step_runs`     | One row per step a run has asked for: **this is the to-do list workers pick from** |
| `events`        | A diary of everything that happened, never edited                                  |

A workflow's steps aren't saved anywhere ahead of time, because they aren't known ahead of time: they are whatever the function asks for. A `step_runs` row appears at the moment a run asks for that step.

On startup, the API calls `engine.sync()`, which saves each workflow's name and `version`. A run belongs to the version it started on, and only workers with that same version work on it. The engine can't see inside your function, so `version` is how you tell it the code changed: bump it when you rename, remove or reorder steps, and old runs stay with workers that still have the old code.

---

## 5. Starting a run

Something calls `startRun`, for example when you press **Start run** in the dashboard. In **one database transaction**, the store:

1. inserts a `workflow_runs` row with status **`queued`**, **marked** as needing its code run (`advance_at` is set);
2. writes the event `run_queued`.

```
workflow_runs:  [run A: queued, marked]
step_runs:      (none)
```

There are no steps yet. Nobody has run the function, so nobody knows what its first step is. The process that starts runs never runs your workflow's code; that's a worker's job.

---

## 6. Workers: the loop that does the work

A worker (`workflowEngine.worker.ts`) is a loop that runs forever:

```
loop:
  is there a marked run?  → run its code, save what it asked for
  is there a ready step?  → run it, renewing its lease as it goes, save the result
  neither                 → sleep 250ms (pollMs), try again
```

**Running a marked run's code** is called **advancing** it (`advanceRun` in `postgres.store.ts`). For run A, in one transaction, the worker locks the run, replays the function against what is saved (nothing), and gets "parked, I need `receive-payment`". So it:

1. removes the mark and sets the run to **`running`**;
2. inserts a `step_runs` row for `receive-payment` with status **`ready`**;
3. writes events: `run_started`, `step_ready`.

```
workflow_runs:  [run A: running]
step_runs:      receive-payment: READY
```

---

## 7. Claiming: how two workers never grab the same step

This is the most important trick in the engine. Imagine all 3 workers asking at the same instant, "give me a ready step". Without care, all three could pick `receive-payment` of run A and charge the customer three times.

The claim query (`claimStep` in `postgres.store.ts`) looks roughly like this:

```sql
SELECT id FROM step_runs
WHERE status = 'ready'
ORDER BY ready_at
LIMIT 1
FOR UPDATE SKIP LOCKED;
```

- **`FOR UPDATE`** locks the row it finds: "I'm taking this one".
- **`SKIP LOCKED`** tells the other workers: "if a row is locked, don't wait for it, just take the next one".

So worker 1 gets step A, worker 2 skips A and gets step B, worker 3 gets C, all at the same moment with no waiting. Then, still in that transaction, the worker marks the step **`running`**, records its `worker_id`, and counts the claim as the step's next **attempt**.

Marked runs are picked the same way, so two workers never run the same run's code at once.

---

## 8. Leases and heartbeats: owning a step for a limited time

The row lock from claiming only lasts for that one transaction. While the step's function runs, which can be seconds or minutes, nothing in the database is locked. So what stops the step being stuck for ever if its worker dies?

A claim comes with a **lease**: "this step is yours until 12:00:30". It is the `lease_expires_at` column, set when the step is claimed, 30 seconds ahead by default (`leaseMs`).

While the step runs, the worker sends a **heartbeat** every third of the lease (`extendLease`): "still here, push my deadline forward". A healthy worker never gets near its deadline, however long the step takes.

A heartbeat only works if the worker still owns the step: the row must be `running`, for this worker, on this attempt. If it isn't, the heartbeat fails, and the worker fires the step's `abortSignal`, the step's cue to stop early if it can.

A step can choose its own lease where the workflow asks for it:

```ts
await ctx.step("score-risk", () => scoreRisk(...), { leaseMs: 10_000 });
```

---

## 9. The orchestrator: when a worker goes silent

The orchestrator (`demo/workflows/orchestrator.ts`) is a separate process running a loop. Every second (`sweepIntervalMs`) it **sweeps**: it looks for `running` steps whose lease has expired, makes each one **`ready`** again, clears its worker, and writes a `step_lease_expired` event. The next worker that asks claims it as **attempt 2**.

**A worker crashes:**

```
0s    worker-2 claims score-risk         attempt 1, lease until 10s
3s    worker-2's machine dies            no more heartbeats
10s   the lease expires
≤11s  the orchestrator sweeps it         step_lease_expired, step_ready
11s   worker-1 claims it                 attempt 2, with a fresh lease
14s   worker-1 completes it              the payment carries on
```

Nobody had to notice the crash. The silence was enough.

**A worker freezes:** JavaScript runs one thing at a time, and heartbeats are timers. A step doing heavy calculation, like `score-risk`'s simulation, blocks its worker, so **no heartbeat can run until the calculation ends**. From outside, busy and dead look the same. Try the **Risk check overloads its worker** preset: the first attempt of `score-risk` blocks for about 18 seconds, past its 10-second lease.

```
0s    worker-3 claims score-risk and starts an 18-second calculation
10s   the lease expires: worker-3 is busy, not dead, but can't say so
≤11s  the orchestrator sweeps it; worker-1 claims attempt 2, done in ~3s
18s   worker-3 finishes and tries to save its result → refused
```

Why refused? Saving a result uses the same ownership check as a heartbeat: the step must be `running`, for this worker, on this attempt. By then it's on attempt 2, so worker-3's write matches nothing. JavaScript can't force a function to stop, so the `abortSignal` is only a request; the refused write is the guarantee.

That's why `score-risk` sets `leaseMs: 10_000`: a normal risk check blocks for 3 to 4.5 seconds, so 10 seconds leaves room for that while still recovering a stuck one quickly.

**What this means for your steps:** a step can run more than once. If worker-2 died after charging the customer but before saving the result, attempt 2 charges again. That is what the step's idempotency key is for (section 12).

The orchestrator never runs your code. It only moves steps back to `ready`.

---

## 10. Running a step, and what happens next

The worker has a claimed step, `receive-payment`, but a step is just a name in a table. Where is its code? Inside your function, as the second argument of `ctx.step("receive-payment", fn)`.

So the worker **replays the function until it asks for that step** (`locate` in `workflowEngine.replay.ts`) and takes the `fn` it was given there. Then it calls it, renewing the lease while it runs. One of two things happens.

**✅ It returned a value:** `completeStep`, in one transaction:

1. locks the run;
2. checks that this worker still owns the step (same worker, same attempt), and refuses the result if not;
3. saves the output, marks the step **`succeeded`** and clears its lease;
4. **advances the run**: replays the function, which now gets this output back and moves on to ask for `validate-account`, so that becomes **`ready`**;
5. or, if the function returned, marks the run **`succeeded`** and saves what it returned;
6. writes events (`step_succeeded`, `step_ready`, …).

**❌ It threw an error:** `failStep`, in one transaction, with the same ownership check:

1. locks the run;
2. saves the error message and marks the step **`failed`**;
3. **advances the run**: replays the function, where `ctx.step` now throws a `StepFailedError`;
4. if the function doesn't catch it, the function has thrown, so the run is marked **`failed`** with that message.

A thrown error is a decision ("this is a sanctions match"), not a lost worker, so the step doesn't run again. Only an expired lease runs a step again.

Here's the payment run with the "Sanctions match" preset:

```
receive-payment   ✅ succeeded
validate-account  ✅ succeeded
score-risk        ✅ succeeded
screen-sanctions  ❌ failed: "Sanctions list match"
                  → the function threw, so the run failed
```

`post-ledger` isn't in the list at all. The function never got that far, so the step was never asked for.

**A function can catch a failure.** If `run` wraps a step in `try`/`catch`, point 4 doesn't happen: the function carries on and asks for whatever it wants next, such as a step that undoes earlier work. The run only fails if the function itself throws.

**A run lasts exactly as long as its function.** When the function returns or throws, the run is over. Any step it asked for that hasn't finished becomes **`skipped`**. One that was still running finds out at its next heartbeat, and its result is refused.

**Why lock the run?** A function can ask for several steps together (`await Promise.all([ctx.step("a", …), ctx.step("b", …)])`), and two workers can finish them at the same moment. The lock makes them take turns. The second one replays with both results saved, so the step after them is asked for once, not twice.

**Why does every change write an event in the same transaction?** The `events` table is the run's diary, which is the event list on the run page. Because the diary entry and the state change are saved together, the diary can never disagree with the current state.

---

## 11. Claim order: which step a worker picks next

When several steps are ready, which one does a worker take? That's the `claimOrder` setting (`demo/workflows/engine.ts`):

- **`sticky` (default):** when a worker finishes a step, it takes the **next step of the same run** right away, inside the same transaction. So a run goes start to finish on one worker. With 3 workers and 10 runs: 3 run at a time, each finishing quickly.
- **`fair`:** take whichever step has waited longest. Runs take turns, so all 10 start and move forward together.
- **`oldest-run-first`:** take a step from the oldest run, on any worker.

Every step is still saved separately in all three modes. `sticky` is only a preference, so if the worker dies, any other worker can continue the run.

---

## 12. Idempotency keys: protecting against duplicates

"Idempotent" means "doing it twice has the same effect as doing it once". There are two kinds of keys:

- **Run key (chosen by the caller):** start a run with `idempotencyKey: "order-123"` twice, and the second call starts nothing and returns the first run's id. This protects against a double click or a repeated HTTP request.
- **Step key (provided by the engine):** a step's function is given `idempotencyKey`, which is always `runId:stepName`, the same on every attempt. A step passes it to outside services, such as a payment provider, so if the step runs again after a lost lease, the provider can say "I've already seen this one" instead of charging twice.

---

## 13. Shutting down gracefully

When you press Ctrl+C on a worker (`closeOnSignals`):

- **First Ctrl+C:** the worker stops claiming new steps but **finishes the step it's on**, then exits. Nothing is cut off mid-way.
- **If that takes longer than `closeTimeoutMs`** (30s), it gives up waiting and exits anyway. The step's lease then expires, and the orchestrator gives it to another worker.
- **Second Ctrl+C:** exits immediately (forced).

---

## 14. The store interface: why Postgres is swappable

The engine never writes SQL itself. It only talks to a `WorkflowStore` interface (`workflowEngine.types.ts`):

```ts
interface WorkflowStore {
  syncWorkflows(...)  startRun(...)
  advanceRun(...)     claimStep(...)
  completeStep(...)   failStep(...)
  extendLease(...)    sweepExpiredLeases()
  close()
}
```

`createPostgresStore()` is one implementation of it. You could write a file-based or SQLite store with the same nine methods, and the engine and workers wouldn't change. The shutdown tests already do this with a fake in-memory store.

The store has rows but not your code, so the methods that advance a run are handed a function that replays it. The store decides nothing about what a run does next: it locks the run, asks, and saves the answer.

---

## 15. The whole picture

```
 Dashboard ──HTTP──▶ API ──startRun──▶ ┌──────────── Postgres ────────────┐
    ▲                 │                │ workflow_runs  step_runs  events │
    └─────reads───────┘                └──────────────────────────────────┘
                                          ▲   advance / claim / heartbeat / complete / fail
                               ┌──────────┼──────────┬─────────────┐
                           worker-1   worker-2   worker-3    orchestrator
                                                             (sweeps expired leases)
```

1. The **API** starts runs (through the engine) and reads tables for the dashboard.
2. **Workers** run your code: the workflow function, to find out what it asks for next, and the steps it asks for.
3. The **orchestrator** gives a step back when its worker goes silent.
4. **Postgres** holds everything, so any process can die and restart without losing saved progress.

---

## What it doesn't handle

- **No retries for errors:** a step that throws once has failed, and the run too unless the function catches it. Only a lost lease runs a step again.
- **No limit on attempts:** a step that crashes its worker every time is handed to the next worker again and again.
- **The diagram is a row.** The dashboard draws a run's steps in the order it asked for them, so steps asked for together look as if they ran one after another.

These and the rest are listed in `workflowEngine/guarantees.md`.

---

**A good way to learn it:** read the files in this order:

1. `demo/workflows/greeting/workflow.ts` (the simplest workflow);
2. `workflowEngine.replay.ts` (replay: `advance` and `locate`);
3. `workflowEngine.worker.ts` (the loop);
4. `advanceRun`, `claimStep` and `completeStep` in `postgres.store.ts` (the database side).

Keep the dashboard open while you start a run, and you can watch each part of this happen live in the event list.
