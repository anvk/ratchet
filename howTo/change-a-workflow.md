# Change a workflow that has runs in progress

Changing a workflow's code is easy when nothing is running. The care is needed for runs that started on the old code and haven't finished. This page covers which changes they survive, and how to roll out one they don't.

The failures and the waiting described here were reproduced with real worker processes holding different code, and the output quoted is from those runs.

## The rule

When a worker with new code picks up a run that is halfway through, it runs your function from the top against what the run has saved. The run carries on only if:

> **The function asks again for everything the run has already saved, under the same names, before it waits on anything new.**

If it doesn't, the run fails with the reason `nondeterministic`.

So what matters is not what you changed, but **whether any run in progress has already passed the place you changed**.

## Which changes are safe

Take this workflow, with a run that has finished `reserve` and is sleeping in `hold`:

<<< @/samples/versions/orderV1.ts

| Change                                              | A run that is past that point                              | A run that hasn't reached it  |
| --------------------------------------------------- | ---------------------------------------------------------- | ----------------------------- |
| Fix a bug inside a step's code                      | Keeps the result it saved. The fix isn't applied to it     | Gets the fix                  |
| Change a step's retries, lease or time limit        | Not affected                                               | Gets the new settings         |
| Add a step **after** everything any run has reached | Carries on, and runs the new step when it gets there       | Same                          |
| Rename a step (`charge` to `take-payment`)          | **Fails:** `nondeterministic`                              | Carries on with the new name  |
| Remove a step                                       | **Fails:** `nondeterministic`                              | Carries on without it         |
| Add a step **before** a step it has saved           | **Fails:** `nondeterministic`                              | Carries on, with the new step |
| Swap the order of two steps                         | Fails if only one of them is saved                         | Carries on in the new order   |
| Change what a step returns                          | Later code gets the **old** shape back from what was saved | Gets the new shape            |
| Change how long a sleep lasts                       | Keeps the length it was saved with                         | Gets the new length           |

The failure looks like this on the run:

```
failed (nondeterministic): The workflow didn't ask again for what it asked for before: reserve, hold
```

Two things follow from the table:

- **Runs are at different points.** The same edit is harmless for one run and fatal for another. Unless you know where every run in progress is, treat a rename, a removal, a reorder or a step added anywhere but the end as unsafe.
- **Not every unsafe change fails.** Swapping two steps that a run hasn't reached just runs them in the new order. That is what you asked for, but nothing warns you that old runs changed behaviour halfway.

## Decide: same version or new version

Ask: **could every run in progress carry on with the new code, and would I be happy with what it does?**

- **Yes.** Leave `version` as it is and deploy. Runs in progress pick the new code up at their next step.
- **No, or not sure.** Change `version`. It costs a slower rollout, and it can't go wrong in the ways above.

`version` is any text you choose. The engine can't see inside your function, so this is the only way it learns the code changed.

## What a new version does

<<< @/samples/versions/orderV2.ts

A run belongs to the version it started on, for good:

- A run started on `"1"` is only worked on by workers whose code says `"1"`.
- A run started on `"2"` is only worked on by workers whose code says `"2"`.

So old runs finish on the old code, new runs start on the new code, and the two never mix. The price is that **both kinds of worker must exist until the old runs are done.**

Each process decides one thing:

| Process                   | What its copy of the code decides                           |
| ------------------------- | ----------------------------------------------------------- |
| Whatever calls `startRun` | The version new runs start on                               |
| The orchestrator          | The version **scheduled** runs start on                     |
| A worker                  | Which runs it can work on: only those of the version it has |

Reading a run, cancelling it, resuming it and sending it a signal work from any process, whatever version it has.

## Roll out a new version

1. **Start workers with the new code, beside the old workers.** Nothing changes yet: there are no version 2 runs for them to take.
2. **Deploy whatever starts runs.** From now on, new runs start on version 2 and go to the new workers.
3. **Deploy the orchestrator.** From now on, scheduled runs start on version 2.
4. **Wait for the version 1 runs to finish.** See the next section.
5. **Stop the old workers.**

If you do step 2 before step 1, nothing is lost. The new runs wait as `queued` until a worker with their version appears.

## Check that no old runs are left

The engine has no call that lists runs by version. With the Postgres store, ask the database:

```sql
SELECT w.name, w.version, r.status, count(*)
FROM ratchet.workflow_runs r
JOIN ratchet.workflows w ON w.id = r.workflow_id
WHERE r.finished_at IS NULL
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3;
```

It lists every workflow version that still has runs in progress. When the old version is no longer in the result, its workers can go.

## Runs that take a long time

A run that sleeps for a month, or waits a week for an approval, keeps its version alive that long. You have three choices:

- **Keep a small number of old workers** until it finishes. One is enough.
- **Cancel the old runs** and start them again on the new version, if your workflow can be started over safely.
- **Avoid the new version** by making the change one the old runs can carry on with, such as adding the new step at the end.

## A simpler way: a new name

A new version needs two sets of workers because one engine can hold only one workflow per name. Creating an engine with two workflows of the same name fails with `Duplicate workflow`.

So you can sidestep it. Leave the old workflow exactly as it is, and add the changed one under a new name, such as `order-v2`:

```ts
createWorkflowEngine({
  workflows: [order, orderV2],
  // ...
});
```

One set of workers now has both. Old runs finish on `order`, and you point `startRun` at `order-v2`. When no `order` runs are left, delete the old workflow from the code.

What it costs:

- **Callers must change the name** they pass to `startRun`.
- **Schedules belong to a workflow by name.** Create them again for the new name and delete the old ones.
- **A concurrency group is its key.** If the key doesn't include the workflow's name, old and new runs share a group, which is usually what you want.

## When it goes wrong

### A run sits there and nothing happens

You removed the last worker of a version that still had runs. The run isn't lost and doesn't fail. It stays `running`, or `queued`, with no error anywhere:

```
finished within 8s with only v2 workers: false
v1 running steps=[reserve:succeeded, hold:sleeping]
```

Start a worker with that version's code again and the run carries on from where it was.

### Runs fail with `nondeterministic` after a deploy

The code changed and `version` didn't. To recover:

1. Put the workflow back as it was, or change it so it asks for everything the failed runs have saved, and deploy that under the **same** version.
2. Resume each failed run. `nondeterministic` is a reason that [can be resumed](./guides/cancel#resume-a-run).

Then make the change again properly, with a new version.

### Resuming an old run

A run you resume stays on the version it started on. Resuming a version 1 run when only version 2 workers exist succeeds, and then the run waits as `queued` until a version 1 worker exists.

## Fix a bug in an old version

Old runs keep running the old code, bugs included. To fix a step for them, deploy the fix to the old workers and **keep their version the same**. That is a change runs in progress can pick up, so it follows the first row of the table.

## Watch out for

- **A wrong version change is silent.** A run with no worker for its version doesn't fail or time out. It waits. Check with the query above.
- **The engine can't warn you that you forgot.** It can only fail the runs it catches taking a different path, and it doesn't catch them all.
- **A fix inside a step doesn't redo steps that already succeeded.** Their saved results stay.
- **Old data keeps its old shape.** After changing what a step returns, code later in the function must cope with both shapes until the old runs are gone.
