# How the engine works

Here's the whole engine from the ground up, using one example throughout: the fake **payment** workflow.

---

## 1. The big idea

A **workflow** is a function that asks for **steps**, one piece of work at a time:

```
                                     ┌→ score-risk ──────┐
receive-payment → validate-account ──┤                   ├→ post-ledger
                                     └→ screen-sanctions ┘
```

Running this by hand would be easy: call five functions. The hard part is everything that can go wrong in real life:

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
    // Asked for together, so the two checks run side by side.
    const [risk] = await Promise.all([
      ctx.step("score-risk", () => scoreRisk(...)),
      ctx.step("screen-sanctions", () => screenSanctions(...)),
    ]);
    await ctx.step("post-ledger", () => postLedger({ ...payment, ... }));
    return { paymentId: payment.paymentId, risk: risk.score };
  },
});
```

`run` is ordinary code. It gets a `ctx` (the "context"):

- `ctx.input`: what the run was started with, such as `{ forceOutcome: "clear" }`;
- `ctx.step(name, fn, options)`: asks for a step, and waits for its result;
- `ctx.sleep(name, ms)`: waits for an amount of time, without holding a worker (section 19);
- `ctx.waitForSignal(name, { timeoutMs })`: waits for something outside to send the run a signal (section 20).

Whatever a step's function returns becomes the step's **output**, and `ctx.step` hands it back, which is how `validate-account` knows the amount from `receive-payment`. If the step's function throws, the step is **tried again** (section 11), and if it fails for good, `ctx.step` throws too. Whatever `run` returns is the **run's output**.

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
| It failed for good          | Throws a `StepFailedError` with the saved message                     |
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

**The rule this puts on your code.** The function must take the same path every time it is given the same saved results. So it may only `await` what `ctx` gives it, and anything that can differ between two runs (the clock, a random number, a request) belongs inside a step, where the result is saved. The engine checks what it can: if the function doesn't ask again for a step, sleep or wait the run already has, or is waiting on something that isn't a step, a sleep or a signal, the run fails with the reason `nondeterministic`.

---

## 4. The tables

The schema (`workflowEngine/src/stores/postgres/schema.sql`) has seven tables. They live in a Postgres schema of their own, named `ratchet`, so in SQL a table's full name is `ratchet.workflow_runs`. Your own tables in the same database can have any names, even these.

| Table           | Holds                                                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `workflows`     | One row per version of a workflow: its name and `version`                                                                                |
| `schedules`     | One row per schedule: a workflow to start by the clock (section 14)                                                                      |
| `workflow_runs` | One row each time someone starts a workflow                                                                                              |
| `step_runs`     | One row per step a run has asked for: **this is the to-do list workers pick from**. Sleeps and waits are rows here too (sections 19, 20) |
| `signals`       | Signals sent to a run that its function hasn't taken (section 20)                                                                        |
| `events`        | A diary of everything that happened, never edited                                                                                        |
| `outbox`        | Messages waiting to be sent to workers, such as "there is work" (section 18)                                                             |

A workflow's steps aren't saved anywhere ahead of time, because they aren't known ahead of time: they are whatever the function asks for. A `step_runs` row appears at the moment a run asks for that step.

The first run of a workflow's version saves that name and `version` as a row of `workflows`, in the transaction that creates the run, and every later run of that version points at the same row. A run belongs to the version it started on, and only workers with that same version work on it. The engine can't see inside your function, so `version` is how you tell it the code changed: bump it when you rename, remove or reorder steps, and old runs stay with workers that still have the old code.

---

## 5. Starting a run

Something calls `startRun`, for example when you press **Start run** in the dashboard. In **one database transaction**, the store:

1. inserts a `workflow_runs` row with status **`queued`**, **marked** as needing its code run (`advance_at` is set), after saving the workflow's name and version if this is the first run of that version;
2. writes the event `run_queued`;
3. saves a `work_ready` message in the `outbox`, so a worker gets told (section 18).

```
workflow_runs:  [run A: queued, marked]
step_runs:      (none)
outbox:         work_ready
```

There are no steps yet. Nobody has run the function, so nobody knows what its first step is. The process that starts runs never runs your workflow's code; that's a worker's job.

`startRun` returns the run's id. With it, **`engine.getRun(runId)`** reads the run back at any time: its status, input, output and failure, and the steps, sleeps and waits it has asked for so far, in order. It only reads. The two queries behind it run in one transaction that sees the database as it was at a single moment, so the steps always match the status read with them.

One kind of run isn't marked straight away: a run that has to wait its turn behind others (section 12).

---

## 6. Workers: the loop that does the work

A worker (`workflowEngine.worker.ts`) is a loop that runs forever:

```
loop:
  is there a marked run?  → run its code, save what it asked for
  is there a ready step?  → run it, renewing its lease as it goes, save the result
  neither                 → wait until told there is work, then try again
```

A worker with nothing to do doesn't keep asking the database. It waits for a message, and section 18 explains where that message comes from.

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
  AND ready_at <= now()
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

The orchestrator (`demo/workflows/orchestrator.ts`) is a separate process running a loop. It has four jobs. This section is about the first. The second, starting runs by the clock, is section 14, the third, passing messages on to workers, is section 18, and the fourth, deleting old runs, is section 21. Every second (`sweepIntervalMs`) it **sweeps**: it looks for `running` steps whose lease has expired, makes each one **`ready`** again, clears its worker, and writes a `step_lease_expired` event. The next worker that asks claims it as **attempt 2**.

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

**What this means for your steps:** a step can run more than once. If worker-2 died after charging the customer but before saving the result, attempt 2 charges again. That is what the step's idempotency key is for (section 16).

The orchestrator never runs your code. Here it only moves steps back to `ready`, and saves a message so a worker gets told.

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
2. if the error can be retried and the step has attempts left, schedules a retry (section 11), and stops there: the run isn't touched;
3. otherwise saves the error message and marks the step **`failed`**, with a `failure_reason`;
4. **advances the run**: replays the function, where `ctx.step` now throws a `StepFailedError`;
5. if the function doesn't catch it, the function has thrown, so the run is marked **`failed`** with that message and reason.

Here's the payment run with the "Sanctions match" preset:

```
receive-payment   ✅ succeeded
validate-account  ✅ succeeded
screen-sanctions  ❌ failed: "Sanctions list match"
                  → the function threw, so the run failed
score-risk        ❌ failed (cancelled), if it was still running: the run is over
```

`post-ledger` isn't in the list at all. The function never got that far, so the step was never asked for.

**A function can catch a failure.** If `run` wraps a step in `try`/`catch`, point 5 doesn't happen: the function carries on and asks for whatever it wants next, such as a step that undoes earlier work. The run only fails if the function itself throws.

**A run lasts exactly as long as its function.** When the function returns or throws, the run is over. Any step it asked for that hasn't finished is stopped. One that hadn't started becomes **`skipped`**. One that was still running becomes **`failed`**, with the reason `cancelled`: its worker finds out at its next heartbeat, and its result is refused.

**Steps side by side.** The payment asks for `score-risk` and `screen-sanctions` in one `Promise.all`, without waiting in between. One replay asks for both, so both become **`ready`** together, and two workers can take one each. Nothing was declared: the function just didn't wait.

```
0s   validate-account succeeds → replay asks for score-risk and screen-sanctions
0s   worker-1 claims score-risk, worker-2 claims screen-sanctions
3s   screen-sanctions succeeds → replay: score-risk has no result yet, nothing new
4s   score-risk succeeds       → replay: both are saved, so it asks for post-ledger
```

**Why lock the run?** Those two steps can finish at the same moment, on two workers. Without care, each replay would see only its own step's result and decide "still waiting for the other", and `post-ledger` would never be asked for. Or both would see both and ask for it twice. The lock makes them take turns. Whichever goes second replays with both results saved, so the step after them is asked for once.

**Why does every change write an event in the same transaction?** The `events` table is the run's diary, which is the event list on the run page. Because the diary entry and the state change are saved together, the diary can never disagree with the current state.

---

## 11. Retries: trying again after an error

Most failures in real systems are temporary: a timeout, a dropped connection, a service restarting. Giving up on the whole payment because a vendor was slow for a second would be silly. So when a step throws, the engine **runs that step again**, and only that step.

**Only the failed step runs again, never the whole workflow.** Every finished step is a checkpoint: its output is saved, and the function gets it back on every replay. Retrying the failed step is resuming from the last checkpoint. The function isn't even replayed for a retry: as far as it knows, the step just hasn't finished yet.

**A retry waits first.** Hammering a struggling service makes it worse, so each retry waits longer than the last (**exponential backoff**): `backoffMs`, then double, then double again, up to `maxBackoffMs` (30 seconds). Each wait is also nudged by up to 20% either way (**jitter**), so a hundred steps that failed at the same moment don't all retry at the same moment too.

```
0.0s   attempt 1 claimed     the vendor times out
       → step_retry_scheduled, ready_at = now + ~0.5s
0.5s   attempt 2 claimed     the vendor times out again
       → step_retry_scheduled, ready_at = now + ~1s
1.5s   attempt 3 claimed     the vendor answers → step_succeeded
```

While it waits, the step is `ready` with `ready_at` in the future, so no worker can claim it yet (section 7). The dashboard shows it as **Retrying**. Try the **Flaky sanctions vendor** preset to watch it happen.

**Not every error should be retried.** "Insufficient funds" or "Sanctions list match" won't change if you ask again. A step throws a **`NonRetryableError`** for those, and it fails at once. The payment workflow turns every decline from the payment service into one.

**Every step has a limit.** After `maxAttempts` (3 unless the step sets its own), the step fails for good (section 10). Errors and lost leases both use up attempts. Try the **Sanctions vendor down for 30 seconds** preset: the vendor times out on all 4 attempts.

A step sets its own where the workflow asks for it:

```ts
await ctx.step("screen-sanctions", () => screenSanctions(...), { maxAttempts: 4, backoffMs: 500 });
```

**A step can be stuck without failing.** Everything above starts with a step that throws. A vendor that never answers doesn't throw: the step just waits. Its worker is fine, so heartbeats keep going and the lease keeps renewing (section 8). A lease only proves the **worker** is alive, not that the **step** is getting anywhere. Left alone, the step would run for ever, and in a concurrency group it would keep its run's slot for ever too (section 12).

So every attempt has a time limit, **`timeoutMs`**. A step can set its own, next to `maxAttempts`. The rest get the engine's `timeoutMs` setting, the one setting with no default, so an engine can't be created without choosing it. Like a step's other settings, the limit is saved on the step's row when the workflow asks for it, and handed to the worker with the claim.

When the limit passes, the worker fires the step's `abortSignal`, stops waiting for it, and records the attempt as failed with the error `Timed out after 6000ms`. From there it's an ordinary failed attempt: it waits out its backoff and runs again, and it uses up one of the step's attempts. Here is a sanctions check whose vendor doesn't answer the first time:

```
0.0s   attempt 1 claimed     the vendor never answers
6.0s   the time limit passes → abortSignal fires, step_retry_scheduled ("Timed out after 6000ms")
6.5s   attempt 2 claimed     the vendor answers → step_succeeded
```

Try the **Sanctions vendor hangs** preset to watch it.

The limit is a timer in the worker. JavaScript can't force a function to stop, so a step that ignores its `abortSignal` carries on in the background; whatever it returns or throws later is thrown away. And a worker that has died or frozen can't run a timer at all, but it can't send heartbeats either, so the lease covers that case.

**When the orchestrator fails a step.** A step that loses its worker on its last attempt is failed by the orchestrator's sweep, not by a worker. The orchestrator doesn't have your code, so it can't replay the function. It **marks** the run instead, the same mark a new run gets (section 5), and the next free worker advances it.

**Resuming a failed run (redrive).** Once you've fixed the cause, you don't have to start again from the beginning. `redriveRun` (the **Resume run** button on the run page) puts the same run back to `queued`. It keeps every step that succeeded, **deletes** the ones that didn't, and marks the run. A worker then replays the function: the saved results come straight back, the function reaches the point where it stopped, and it asks for the missing steps as if for the first time. So a resumed step is a new row with a fresh set of attempts.

Nothing is lost by deleting: the events table still has every earlier attempt. And it is safe against a worker that somehow still holds one of the old steps, because the row its claim points at is gone, so its heartbeat fails and its result is refused.

It's only offered for the reasons a fix can cure, not `non_retryable`: asking again won't change a decision. Try **Sanctions vendor down for 30 seconds**: the run fails as "Out of attempts"; wait for the half minute to pass, press **Resume run**, and the payment goes through without receiving or validating it again.

**A failure says why.** Every failure is final unless the run is redriven, so the status is just `failed`. The `failure_reason` column on the step and the run says why, and that tells you what to do about it:

| `failure_reason`     | What happened                                                    | What to do                                                                       |
| -------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `non_retryable`      | A step, or the function, threw a `NonRetryableError`             | Nothing to fix: it was a decision                                                |
| `attempts_exhausted` | A step kept throwing until it ran out of attempts                | Fix the cause (a vendor outage, a bug), then redrive the run                     |
| `lost_worker`        | A step kept losing its worker until it ran out of attempts       | Find what kills or stalls the worker                                             |
| `unknown_step`       | The worker's code never asked for the step it had claimed        | The code changed without a new `version`                                         |
| `workflow_error`     | The function itself threw, or gave a step a bad name or settings | Fix the workflow's code                                                          |
| `nondeterministic`   | The function took a different path than its saved steps show     | The code changed without a new `version`, or decides on something outside a step |
| `cancelled`          | A step only: it was running when its run ended or was cancelled  | Nothing: the run's own status says what happened to the run                      |

The dashboard shows the reason next to the Failed badge.

---

## 12. Concurrency groups: runs that mustn't overlap

Some runs must not happen at the same time. Two payments from the same account are the classic case: each checks the balance, each sees enough money, and together they spend it twice. Running them one after the other fixes that, and a workflow can ask for it:

```ts
defineWorkflow<PaymentInput>({
  name: "payment",
  version: "1",
  concurrency: { key: (input) => (input.account ? `account:${input.account}` : null), limit: 1 },
  async run(ctx) { ... },
});
```

When a run starts, the engine calls `key` with the run's input. Runs that get the same key form a **group**, and at most `limit` runs of a group are in progress at once. A run whose key is `null` is in no group and never waits. Payments from different accounts get different keys, so they don't hold each other up.

**How a run waits.** Remember from section 5 that a new run is **marked**, and that the mark is what makes a worker run its code. A run whose group is full is simply created **without the mark**. No worker looks at it, its function never runs, and so it has no steps. It stays `queued`.

**How it gets its turn.** A run in a group holds one of the group's **slots** from the moment it is admitted (`admitted_at`) until it finishes. When a run finishes, in the same transaction that finishes it, the store looks for the group's oldest waiting run and **admits** it: sets `admitted_at`, marks it, and writes `run_admitted`. From then on it is an ordinary run.

```
payment A (acct_shared)   run_queued → run_admitted → run_started → ... → run_succeeded
payment B (acct_shared)   run_queued → run_waiting ─────────────────────▶ run_admitted → run_started → ...
payment C (acct_shared)   run_queued → run_waiting ──────────────────────────────────────────────────▶ ...
```

**Slots are counted, never stored.** There is no "slots in use" number that could drift. Whenever the store needs to know, it counts the group's runs that are admitted and not finished. A run that fails frees its slot exactly as one that succeeds does, because both set `finished_at`.

**Two runs starting at the same instant.** Both would count "0 in use" and both would go ahead. So starting, finishing and redriving a run all take a **lock on the group's key** before they count, and hold it until their transaction ends. Whoever comes second waits, then counts again and sees the first. It is a Postgres advisory lock, which needs no row to exist: just a number made from the key.

**Redrive.** A failed run gave up its slot when it failed, and another run may have taken it since. So a redriven run goes back in line, as a newly started run would, and waits if the group is full.

Try the **Payments from one account (one at a time)** preset: press **Start run** three or four times and watch the list. One payment runs while the rest sit at **Queued**, and each starts as the one before it finishes.

---

## 13. Cancelling a run

Sometimes you want a run to stop: it was started by mistake, or it is taking too long and holding its group's slot (section 12). `cancelRun` (the **Cancel run** button on the run page) stops any run that hasn't finished, in one transaction:

- the run becomes **`cancelled`**, and loses its mark, so no worker runs its function again;
- a step that's `running` becomes `failed`, with the reason `cancelled`;
- steps that are `ready` become `skipped`;
- if the run held its group's slot, the slot goes to the next waiting run.

```
receive-payment   ✅ succeeded
validate-account  ✅ succeeded
score-risk        ❌ failed (cancelled)     it was running
screen-sanctions  – skipped                 it was ready, nobody had claimed it
                                            → run_cancelled
```

This is the same thing that happens to unfinished steps when a function ends by itself (section 10). A cancel is that ending, asked for from outside.

**Cancelled isn't failed.** Nothing went wrong, so the run has its own status and no `failure_reason`, and the dashboard counts it in its own tab.

**The function isn't told.** A cancel ends the run at once. The function doesn't get a chance to catch anything or to undo earlier steps, the way it can when a step fails. If a cancelled payment was half done, that is for whoever cancelled it to deal with.

**How the worker finds out.** The cut-off step is no longer `running`, so the next heartbeat its worker sends fails (section 8). That fires the step's `abortSignal`, and whatever the step returns is refused. But a heartbeat comes only every third of the lease, which is 10 seconds by default. So the cancel also saves a **`run_cancelled` message** naming the run (section 18), and the worker running the step sends a heartbeat the moment it hears, about a tenth of a second later. The run is over the moment you cancel; the message only makes the step's code hear sooner.

**A run that is waiting for a slot** can be cancelled too. It never gets the slot: when one comes free, it goes to the next run in line.

**Changing your mind.** A cancelled run can be resumed with **Resume run** (section 11), like a failed one. It keeps the steps that succeeded and asks for the rest again.

---

## 14. Schedules: starting runs by the clock

A run can start because something calls `startRun`, or because the clock says it's time. For the second you create a **schedule**:

```ts
await engine.schedules.create({
  workflow: "greeting",
  name: "every-minute",
  cron: "* * * * *",
  input: { name: "the scheduler" },
});
```

A schedule belongs to a workflow and has a **name**, the **input** its runs start with, and a time. A workflow can have any number of them, each with its own input.

The demo creates exactly this schedule when its API starts (`demo/workflows/api.ts`), so a greeting run appears on the runs page every minute. The **Schedules** panel there lists each schedule with its next and last run, and a button to pause or resume it.

**It repeats, or it fires once.** A repeating schedule has a **cron expression**: the usual five fields, read in **UTC**. `0 2 * * *` is two o'clock every night, and `*/15 * * * *` is every quarter of an hour. An expression that can't be read, or that never comes round, is rejected.

A one-time schedule has a moment, `at`, in place of the expression:

```ts
await engine.schedules.create({
  workflow: "greeting",
  name: "launch-day",
  at: new Date("2027-03-01T09:00:00Z"),
  input: { name: "everyone" },
});
```

It starts one run at that moment, and its row stays afterwards with nothing left to fire. A moment that has already passed is rejected. A schedule can't change from one kind to the other.

**A schedule is a row, not part of the workflow.** When a workflow runs, and with what input, changes while everything is running, so a schedule lives only in the `schedules` table and is created and changed through the engine:

| Call                      | What it does                                          | Returns `false` when                                            |
| ------------------------- | ----------------------------------------------------- | --------------------------------------------------------------- |
| `engine.schedules.create` | Saves a schedule, due at its next tick or at its `at` | the workflow already has a schedule with that name              |
| `engine.schedules.update` | Changes the cron, the `at` or the input               | there's no such schedule, or it's a one-time one that has fired |
| `engine.schedules.pause`  | Stops it firing                                       | there's no such schedule, or it's already paused                |
| `engine.schedules.resume` | Lets it fire again                                    | there's no such schedule, or it isn't paused                    |
| `engine.schedules.delete` | Removes it. The runs it started stay, and keep its id | there's no such schedule                                        |

A sixth method only reads. **`engine.schedules.list()`** returns the schedules of the engine's workflows, ordered by workflow and name: each one's cron and input, when it fires next, when it last fired, since when it has been paused, and the error of its last try if that failed.

`false` means the call didn't apply and nothing changed, as with `cancelRun` (section 13). A request that could never be right throws instead: a workflow the engine doesn't have, a cron that can't be read, both a `cron` and an `at`.

Because it's a row, a schedule survives restarts, and deploying a new version of its workflow doesn't touch it. It also means a new database has no schedules until something creates them. Creating the same schedule at every startup is safe: the second time, the name is taken and the call returns `false`.

A schedule belongs to a workflow by name, not to one version of it. Its runs start on whichever version the orchestrator that fires it has.

**Changing one.** A new cron takes effect from now: the next run is at the new expression's first tick after the change. Changing only the input leaves the next tick where it was, and the next run starts with the new input.

**Pausing.** A paused schedule starts nothing. When a repeating schedule is resumed, it carries on from the first tick after that moment, and the ticks that passed while it was paused start no runs: pausing it meant those runs weren't wanted. A one-time schedule has only one tick, so if its moment passed while it was paused, it fires when it's resumed.

**Who starts the run?** The orchestrator (section 9). Each row holds the time it's next due, `next_fire_at`. On each of its rounds, a second apart, the orchestrator looks for rows that are due and not paused, among the schedules of the workflows it has, and starts a run for each. A schedule of a workflow it doesn't have is left alone: it may belong to another engine using the same database.

**The hard part is two orchestrators.** Running more than one is allowed, and it's what happens for a moment in every deploy. If each one looks at the clock, sees that it's two o'clock and starts the nightly run, the workflow runs twice:

```
orchestrator-1: is "nightly" due? yes → start a run
orchestrator-2: is "nightly" due? yes → start a run      ← a second run for the same night
```

This is the claiming problem from section 7 again, with a schedule in place of a step, and the same trick settles it. Firing a schedule is **one transaction**:

```sql
SELECT ... FROM schedules
WHERE next_fire_at <= now() AND paused_at IS NULL
ORDER BY next_fire_at
LIMIT 1
FOR UPDATE SKIP LOCKED;
```

1. lock a due schedule's row, skipping any row that's locked;
2. insert the run with the row's input, exactly as `startRun` would (section 5);
3. move the row's `next_fire_at` on to the schedule's next tick, or clear it for a one-time schedule.

```
orchestrator-1: locks "nightly". Starts the run. Sets next_fire_at to tomorrow. Commits.
orchestrator-2: "nightly" is locked → skips it. Looks again a second later: it isn't due any more.
```

Because the run and the new `next_fire_at` are saved together, there's no moment at which the run exists but the schedule still looks due, or the schedule has moved on but the run was never created.

An update or a resume locks the same row, so an edit and a firing take turns: the firing skips a row that's being edited and finds it again on its next round.

**The store asks the engine about the run.** A schedule's input is only known once its row is read, and the store has rows but not your code. So the engine hands `fireDueSchedules` a function, `scheduledRunFor`: given a due schedule's workflow and input, it returns the workflow's definition and the concurrency group that input falls in (section 12).

**A schedule whose `key` function throws.** `engine.schedules` tries a schedule's input on the workflow's `key` function when the schedule is created, and when its input is changed. If the function throws, the request is refused and nothing is saved. So a saved schedule's input worked when it was saved, and only a later change to the `key` function's code can make it throw when the schedule is due.

When that happens, no run is started. The store saves the error's message on the schedule's row, in **`last_error`**, and leaves the schedule due. The orchestrator also prints the error. The round then carries on with the other due schedules, passing this one over:

```
round 1:  "nightly" is due → key throws → last_error = "Cannot read properties of undefined"
          "hourly" is due  → starts its run
round 2:  "nightly" is still due → key throws again → last_error saved again
          ...
          (the key function is fixed and the orchestrator restarted)
round N:  "nightly" is still due → starts its run, for the tick it first came due at → last_error = null
```

`last_error` is cleared when the schedule starts a run, and when its input is changed.

**A second line that fails out loud.** Every run a schedule starts records which schedule it was and which tick it was for (`schedule_id` and `scheduled_for`), and the database refuses two runs with the same pair. The lock is what keeps a schedule from firing twice. The rule in the database is there so that a mistake in the locking shows up as an error instead of as a workflow that quietly ran twice. It's also why schedules don't use a run idempotency key (section 16): a repeated key returns the first run without complaint, which would hide exactly this mistake.

`schedule_id` is a plain id, not a foreign key. With a foreign key, deleting a schedule would have to update every run it ever started, and so lock them. Without one, every schedule operation touches the schedule's row and nothing else.

**Missed ticks start one run.** If no orchestrator was running for three hours, an every-minute schedule has missed 180 ticks. Starting 180 runs at once would help nobody. The first orchestrator back starts **one** run, for the oldest tick that was missed, and sets `next_fire_at` to the first tick after now. A one-time schedule whose moment was missed this way fires when an orchestrator is back. This is different from pausing, which starts no run for the ticks it skipped: nobody chose for the orchestrator to be down.

**A scheduled run is an ordinary run.** It's created by the same code as any other, so it waits its turn in a concurrency group (section 12), can be cancelled (section 13) and writes the same events. The differences are the two columns above, its `run_queued` event, which names the schedule, and what happens at the schedule's next tick.

**When a run outlasts the gap between ticks.** A schedule never has two of its runs going at once. A tick that finds the last one unfinished **starts nothing**, and isn't made up later:

```
09:00  tick → run A starts
09:05  tick → A is still going → skipped
09:12         A finishes
09:15  tick → run B starts
```

The check is one more step in the firing transaction: is there a run with this schedule's `schedule_id` and no `finished_at`? Only the schedule's own runs count, and a run counts until it has succeeded, failed or been cancelled, so one waiting in a concurrency group (section 12) or redriven (section 11) counts too.

A skipped tick has no run of its own to write an event on, so the event goes on the run that was in the way: run A gets a **`schedule_tick_skipped`** event naming the schedule and the tick.

**Where the lock fits.** When a schedule fires, its row is locked before anything else, and the run is then started under it in the usual way (section 12). Nothing that holds a run or a group ever needs a schedule, so firing a schedule can't deadlock with them.

---

---

## 15. Claim order: which step a worker picks next

When several steps are ready, which one does a worker take? That's the `claimOrder` setting (`demo/workflows/engine.ts`):

- **`sticky` (default):** when a worker finishes a step, it takes the **next step of the same run** right away, inside the same transaction. So a run goes start to finish on one worker. With 3 workers and 10 runs: 3 run at a time, each finishing quickly.
- **`fair`:** take whichever step has waited longest. Runs take turns, so all 10 start and move forward together.
- **`oldest-run-first`:** take a step from the oldest run, on any worker.

Every step is still saved separately in all three modes. `sticky` is only a preference, so if the worker dies, any other worker can continue the run.

---

## 16. Idempotency keys: protecting against duplicates

Leases and retries both mean a step can run **more than once**: in the freeze example, worker-3 really did compute the risk score, and its work was thrown away. If a step does something with side effects and then fails, or its worker crashes before saving, the next attempt does it again. So steps run **at least once**, and any step with side effects must be safe to repeat.

"Idempotent" means "doing it twice has the same effect as doing it once". There are two kinds of keys:

- **Run key (chosen by the caller):** start a run with `idempotencyKey: "order-123"` twice, and the second call starts nothing and returns the first run's id. This protects against a double click or a repeated HTTP request.
- **Step key (provided by the engine):** a step's function is given `idempotencyKey`, which is always `runId:stepName`, the same on every attempt. A step passes it to outside services, such as a payment provider, so if the step ever runs again, the provider can say "I've already seen this one" instead of charging twice.

In the freeze example, running `score-risk` twice was harmless because it only calculates. `post-ledger` is different: it writes money movements.

**The double charge.** Try the **Ledger write times out** preset. `post-ledger`'s first attempt writes the debit and credit, then its reply "times out", so the step throws. From the worker's side, it can't tell the write worked. The engine does the right thing and retries, and without care attempt 2 would write the ledger **again**:

```
debit  957.76     ← attempt 1
credit 957.76
debit  957.76     ← attempt 2: the customer is charged twice
credit 957.76
```

The run would even show **Passed**. Nothing would look wrong.

**The fix belongs in the step, not the engine.** The engine can't know whether a write landed when the reply was lost; only the ledger can recognise a repeat. So the ledger has a unique key on `(payment_id, direction)`, and posting uses `ON CONFLICT DO NOTHING`. The second post finds the entries already there and changes nothing: one debit, one credit, however many attempts it takes. That's what "idempotent" means in practice, and it's the general rule: **the engine retries; each step makes its own side effects safe to repeat.**

---

## 17. Shutting down gracefully

When you press Ctrl+C on a worker (`closeOnSignals`):

- **First Ctrl+C:** the worker stops claiming new steps but **finishes the step it's on**, then exits. Nothing is cut off mid-way.
- **If that takes longer than `closeTimeoutMs`** (30s), it gives up waiting and exits anyway. The step's lease then expires, and the orchestrator gives it to another worker.
- **Second Ctrl+C:** exits immediately (forced).

---

## 18. Messages: how a worker hears there is work

A worker with nothing to do could ask the database "anything for me?" a few times a second. With ten workers that is dozens of queries a second that find nothing. So workers don't ask. They wait to be **told**.

```
store ──(same transaction)──▶ outbox ──(the orchestrator's relay)──▶ message broker ──▶ workers
```

**1. The store saves a message with the work.** Whenever a change leaves something for a worker to do, the same transaction inserts a row in the `outbox` table: a `work_ready` message. That happens when:

- a run is marked: it was started, resumed, given its turn (section 12) or fired by a schedule, or one of its steps lost its worker for the last time;
- a run's function asks for a step that nobody takes on the spot;
- a step will retry, in which case the message is held back until the step's wait is over;
- the orchestrator makes a lost step ready again.

Because the work and the message are saved together, there is never one without the other. If the transaction fails, both are gone.

**2. The orchestrator relays it.** Ten times a second (`relayIntervalMs`), the orchestrator's **relay** takes the outbox's due rows, hands them to the **message broker** and deletes them, in one transaction. If the broker can't be reached, the delete is undone and the rows are tried again a second later.

**3. The broker tells every worker.** `createPostgresMessageBroker()` uses Postgres's own `LISTEN`/`NOTIFY`: each worker holds a connection that listens, and Postgres pushes the message to all of them. A worker that was waiting wakes up and goes round its loop.

**Why not notify straight from `startRun`?** The store could call the broker itself. But then a crash between saving the run and sending the message would leave a run nobody was told about. Saving the message in the same transaction and sending it afterwards closes that gap, and it means the store never needs to know what the broker is.

**A message only says "look".** `work_ready` doesn't name a run or a step, and a worker that hears it does nothing special: it runs its ordinary loop, and claiming (section 7) decides who gets what. That keeps messages harmless:

- A message that arrives twice just makes workers look twice.
- Fifty runs started at once leave fifty rows, and the relay sends **one** message for all of them, since they all mean the same thing.
- Every waiting worker wakes for one new step. One claims it, and the rest find nothing and wait again.

**The other message: `run_cancelled`.** One message does name something. When a run is cancelled while a worker is running one of its steps (section 13), the cancel's transaction saves a `run_cancelled` row with the run's id, and the relay publishes it like the others. Every worker receives it. The one running a step of that run sends the step's heartbeat at once; the rest ignore it. It is still only a hint: the heartbeat asks the database whether the step is the worker's, and the database's answer is what stops the step. If the message never arrives, the next ordinary heartbeat does the same job later.

**A step the worker takes itself needs no message.** With `sticky` claim order (section 15), a worker that finishes a step takes the run's next step in the same transaction. No other worker could take it, so nothing is saved for it.

**What if a message is lost?** `NOTIFY` isn't kept for a worker whose connection is down at that moment. Two things cover that:

- When the broker's listening connection drops, it reconnects by itself and tells its workers to look, since it can't know what it missed.
- Every worker also looks by itself **every 30 seconds**, whatever it has heard. So a lost message makes a step late, never stuck.

**Without an orchestrator, nothing is relayed.** Messages pile up in the outbox and workers find work only on their 30-second look. Starting the orchestrator sends the backlog as one message.

**A worker never misses a message while it is looking.** Suppose a worker's query finds nothing, and a run is started a moment later, before the worker starts waiting. The worker notes every message from the moment it begins to look. If one came in meanwhile, it looks again instead of waiting.

---

## 19. Sleeps: waiting without a worker

Sometimes a workflow has to wait: three days before a reminder, an hour before checking again. `ctx.sleep` does that:

```ts
await ctx.step("send-invoice", () => sendInvoice(...));
await ctx.sleep("wait-for-payment", 3 * 24 * 60 * 60 * 1000);
await ctx.step("send-reminder", () => sendReminder(...));
```

A step that waited three days would hold a worker for three days, and start again from zero if that worker restarted. A sleep holds nobody. It is three things saved in the database, in the one transaction where the function asks for it:

```
step_runs:      send-invoice: SUCCEEDED
                wait-for-payment: SLEEPING   kind: sleep, over on the 4th at 12:00
workflow_runs:  [run A: running, marked for the 4th at 12:00]
outbox:         work_ready, held back until the 4th at 12:00
```

- **A row in `step_runs`**, of the kind `sleep`, with the status **`sleeping`** and the moment it is over. Workers claim rows that are `ready`, so nobody ever claims it.
- **The run's mark, set to that moment.** A mark normally means "run this function now" (section 6). For a sleeping run it means "run it from then on", and workers pass over the run until then.
- **A message held back until that moment**, the way a retry's message waits for its backoff (section 18).

**Nobody watches the clock.** When the moment comes, the relay sends the held message like any other. A worker wakes, finds a run whose mark is now due, and advances it. Advancing first turns every sleep whose time has passed into `succeeded`, and then replays the function, which finds its sleep over and carries on to `send-reminder`. If the message is lost, a worker's own look every 30 seconds finds the run instead.

**A sleep is over for good.** On every later replay the function goes straight past it, the same as a step whose result is saved. And it is counted from when the function first asked, by the database's clock: running the function again doesn't start it again.

**Steps beside a sleep.** A sleep can be asked for together with steps, in a `Promise.all`. The steps run meanwhile. Each one that finishes advances the run, which leaves the sleep sleeping and puts the run's mark back on the moment the sleep is over. With several sleeps, the mark is on whichever ends first.

**When the run ends first.** A sleep that isn't over when its run finishes, or is cancelled (section 13), becomes `skipped`, and the mark is removed, so nothing wakes the run later. Resuming the run (section 11) keeps the sleeps that were over and starts the others again in full.

**The rules.** A sleep has a name, as a step does, and the two can't share one: the name is how a replay recognises it. Its length is a whole number of milliseconds. And a sleep is never shorter than asked, but it ends a little late: about a tenth of a second, the relay's interval.

---

## 20. Signals: waiting for something outside

A sleep waits for the clock. Sometimes a workflow waits for a person or another system instead: a manager's approval, a payment provider's callback. `ctx.waitForSignal` does that:

```ts
await ctx.step("request-approval", () => emailManager(...));
const approval = await ctx.waitForSignal("approved", { timeoutMs: 3 * 24 * 60 * 60 * 1000 });
if (approval === null) return ctx.step("escalate", () => tellDirector(...));
await ctx.step("pay", () => pay({ approvedBy: approval.payload.by }));
```

Whatever hears the answer, usually your API, sends it to the run:

```ts
await engine.sendSignal({ runId, name: "approved", payload: { by: "ada" } });
```

**A wait is saved the way a sleep is.** It is a row in `step_runs`, of the kind `wait`, with the status **`waiting`**. Nobody claims it and no worker is held. Every wait has a time limit, `timeoutMs`, so the row also has the moment the wait gives up, and the run's mark and a held message are set to that moment, exactly as for a sleep. The limit isn't optional: a signal that is never sent then shows up as a timeout the function has to deal with, and not as a run that waits for ever.

**Sending a signal saves it, and nothing more.** `sendSignal` writes a row in the `signals` table. If the run is waiting for a signal of that name, it also marks the run to be advanced now and saves a `work_ready` message, so a worker picks the run up:

```
signals:        [run A, "approved", { by: "ada" }]
step_runs:      approved: WAITING      kind: wait, gives up on the 4th at 12:00
workflow_runs:  [run A: running, marked for now]
```

**Advancing hands it over.** Before it replays the function, an advance ends the run's waits, in this order:

1. A wait with a signal of its name saved **takes the oldest one**. The signal's row is deleted, its payload becomes the wait's output, and the wait is `succeeded`.
2. A wait still waiting whose time limit has passed becomes **`timed_out`**.

Then the function is replayed. `ctx.waitForSignal` hands back `{ payload }` for a wait that got its signal and `null` for one that timed out, and the function carries on.

**A signal can arrive early.** The sender can't see how far a run has got. If `approved` is sent while `request-approval` is still running, there is no wait yet. The signal is saved all the same, and marks nothing. When the function reaches the wait, the advance saves it as `waiting`, sees a signal of its name already there, and marks the run to be advanced once more, which hands the signal over.

**One outcome, for good.** A wait ends once, as received or as timed out, and that is what every later replay sees. This is why the time limit is part of the wait and not a sleep raced against it: with two separate things, a signal that came after the sleep ended would make a later replay take the other path. A signal that comes after a wait timed out is not handed to it. It stays saved.

**When the run ends first.** A wait that isn't over when its run finishes or is cancelled becomes `skipped`. A signal sent to a run that has finished is refused: `sendSignal` returns `false` and saves nothing. Resuming a run (section 11) keeps the waits that got their signal, with their payloads, and asks again for one that timed out, which then takes a signal that came in the meantime.

**The rules.** A wait's name is the signal's name, and like any name it is used once in a run, so a run waits for a given signal once. In a loop, put the counter in the name, and send the signal under that name. A step, a sleep and a wait can't share a name. `timeoutMs` is required, and is a whole, positive number of milliseconds.

---

## 21. Retention: deleting old runs

Every run leaves rows behind: its own, one for each step, sleep and wait, and an event for everything that happened. An engine keeps them all for ever unless it is told how long to keep them:

```ts
createWorkflowEngine({
  ...
  settings: { timeoutMs: 60_000, retentionMs: 30 * 24 * 60 * 60 * 1000 }, // 30 days
});
```

**`retentionMs`** is how long a run is kept after it has **finished**. There is no default. Without it, nothing is ever deleted.

With it, the orchestrator adds a job to its round (section 9). Every `sweepIntervalMs` it asks the store to delete the runs that finished longer ago than that:

```sql
DELETE FROM workflow_runs WHERE id IN (
  SELECT r.id FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
  WHERE w.name IN (...this engine's workflows...)
    AND r.finished_at < now() - retentionMs
  ORDER BY r.finished_at
  LIMIT 1000
  FOR UPDATE OF r SKIP LOCKED
)
```

- **Only finished runs.** A run that is queued, running, sleeping or waiting has no `finished_at`, so it is never found, however old it is. A redrive clears `finished_at`, so a redriven run is kept until it finishes again, and then for `retentionMs` more.
- **Everything of the run goes with it.** Its steps, events and unread signals point at the run with `ON DELETE CASCADE`, so the database removes them in the same statement.
- **A thousand at a time.** The runs finished longest go first. A large backlog is cleared over several rounds, a second apart, so no single statement holds many rows for long.
- **Only this engine's workflows.** Engines running side by side can keep their runs for different lengths of time.

Deleting a run has three consequences. Its idempotency key is free again, so a later `startRun` with that key starts a new run (section 16). A failed run can't be redriven once it is gone, so `retentionMs` is also how long there is to redrive a failure. And the runs a schedule started are that schedule's history, which goes with them.

---

## 22. The store interface: why Postgres is swappable

The engine never writes SQL itself. It only talks to a `WorkflowStore` interface (`workflowEngine.types.ts`):

```ts
interface WorkflowStore {
  startRun(...)       getRun(...)
  advanceRun(...)     claimStep(...)
  completeStep(...)   failStep(...)
  extendLease(...)    sweepExpiredLeases()
  deleteFinishedRuns(...)
  redriveRun(...)     cancelRun(...)
  sendSignal(...)
  listSchedules(...)  createSchedule(...)
  updateSchedule(...) deleteSchedule(...)
  setSchedulePaused(...)
  fireDueSchedules(...)
  relayMessages(...)
  close()
}
```

`createPostgresStore()` is one implementation of it. You could write a file-based or SQLite store with the same twenty methods, and the engine and workers wouldn't change. The shutdown tests already do this with a fake in-memory store.

The store has rows but not your code, so the methods that advance a run are handed a function that replays it. The store decides nothing about what a run does next: it locks the run, asks, and saves the answer.

The message broker is swappable the same way. It is a `MessageBroker`, with three methods: `publish`, `subscribe` and `close`.

---

## 23. The whole picture

```
 Dashboard ──HTTP──▶ API ──startRun──▶ ┌────────────────── Postgres ───────────────────┐
    ▲                 │                │ workflow_runs step_runs signals events outbox │
    └─────reads───────┘                └───────────────────────────────────────────────┘
                                          ▲   advance / claim / heartbeat / complete / fail
                               ┌──────────┼──────────┬─────────────┐
                           worker-1   worker-2   worker-3    orchestrator
                               ▲          ▲          ▲       (sweeps expired leases,
                               └──────────┴──────────┴────── fires due schedules,
                                    "there is work"           relays messages,
                                                              deletes old runs)
```

1. The **API** starts runs (through the engine) and reads tables for the dashboard.
2. **Workers** run your code: the workflow function, to find out what it asks for next, and the steps it asks for.
3. The **orchestrator** gives a step back when its worker goes silent, starts the runs that schedules call for, tells workers when there is work, and deletes runs older than `retentionMs`.
4. **Postgres** holds everything, so any process can die and restart without losing saved progress.

---

## What it doesn't handle

- **A cancelled run can't clean up after itself.** Its function isn't run again, so nothing undoes the steps that had finished.
- **A step that ignores its `abortSignal` keeps running after its time limit.** Its result is thrown away, but the work it does in the meantime still happens.
- **The engine doesn't know a workflow's shape.** It learns each step when the function asks for it. The diagram in the demo's dashboard is drawn from a description each demo workflow writes by hand, next to its code.

The full list of limitations is in `workflowEngine/guarantees.md`.

---

**A good way to learn it:** read the files in this order:

1. `demo/workflows/greeting/workflow.ts` (the simplest workflow);
2. `workflowEngine.replay.ts` (replay: `advance` and `locate`);
3. `workflowEngine.worker.ts` (the loop);
4. `advanceRun`, `claimStep` and `completeStep` in `postgres.store.ts` (the database side).

Keep the dashboard open while you start a run, and you can watch each part of this happen live in the event list.
