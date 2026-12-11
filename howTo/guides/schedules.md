# Schedules

A schedule starts runs of a workflow by the clock: every night, every five minutes, or once at a given moment.

## Create a repeating schedule

<<< @/samples/schedules.ts#cron

`engine.schedules.create` takes:

| Field      | What it is                                                                       |
| ---------- | -------------------------------------------------------------------------------- |
| `workflow` | The workflow to start                                                            |
| `name`     | The schedule's name, unique within its workflow                                  |
| `cron`     | When it repeats. Give this or `at`, not both                                     |
| `at`       | The one moment it fires. Give this or `cron`                                     |
| `input`    | Optional. What each of its runs starts with. An empty object if you leave it out |

It returns `true` when the schedule was saved, and `false`, changing nothing, when the workflow already has a schedule with that name.

A workflow can have any number of schedules, each with its own input.

### Cron expressions

Five fields, read in **UTC**:

```
┌───────── minute        0-59
│ ┌─────── hour          0-23
│ │ ┌───── day of month  1-31
│ │ │ ┌─── month         1-12
│ │ │ │ ┌─ day of week   0-6, Sunday is 0 (7 also means Sunday)
* * * * *
```

Each field takes `*`, a number, a range (`1-5`), a list (`1,15`) and a step (`*/15`, `0-30/10`).

| Expression     | Fires                                    |
| -------------- | ---------------------------------------- |
| `* * * * *`    | Every minute                             |
| `*/15 * * * *` | Every quarter of an hour                 |
| `30 2 * * *`   | Every day at 02:30 UTC                   |
| `0 9 * * 1-5`  | Monday to Friday at 09:00 UTC            |
| `0 0 1 * *`    | The first day of every month at midnight |

Names such as `MON` or `JAN` and shortcuts such as `@daily` aren't supported.

## Create a one-time schedule

<<< @/samples/schedules.ts#once

It starts one run at that moment. The schedule stays afterwards, with nothing left to fire. A moment that has already passed is refused.

## Where to create schedules

Schedules live in the database, not in the workflow's code. They are created once, survive restarts, and aren't touched by a deploy.

A new database has none. Create yours when your application starts. Creating the same schedule again is safe: the name is taken, so the call returns `false` and changes nothing.

## Change, pause and delete

<<< @/samples/schedules.ts#change

| Call                      | What it does                                | Returns `false` when                                        |
| ------------------------- | ------------------------------------------- | ----------------------------------------------------------- |
| `engine.schedules.update` | Changes the `cron`, the `at` or the `input` | There is no such schedule, or it fires once and already has |
| `engine.schedules.pause`  | Stops it firing                             | There is no such schedule, or it is already paused          |
| `engine.schedules.resume` | Lets it fire again                          | There is no such schedule, or it isn't paused               |
| `engine.schedules.delete` | Removes it. The runs it started stay        | There is no such schedule                                   |

- **A new `cron` takes effect from now.** The next run is at the new expression's first tick after the change.
- **A new `input` alone keeps the next tick,** and the next run starts with the new input.
- **A paused schedule starts nothing.** When it is resumed, it carries on from the next tick. The ticks that passed while it was paused start no runs.
- **A schedule can't change kind.** A repeating one can't become a one-time one, or the other way round.

## List schedules

<<< @/samples/schedules.ts#list

Each schedule has its `workflow`, `name`, `cron`, `input`, `nextFireAt`, `lastFiredAt`, `pausedAt`, `lastError` and `createdAt`.

## What the engine does

The **orchestrator** starts scheduled runs. Every `sweepIntervalMs`, 1 second by default, it looks for schedules that are due and not paused, and starts a run for each.

- **One run per tick.** Two orchestrators running at once, as during a deploy, still start one run.
- **A scheduled run is an ordinary run.** It retries, can be cancelled and read, and waits its turn in a concurrency group like any other.
- **Its version is the orchestrator's.** A schedule belongs to a workflow by name. Its runs start on whichever version the orchestrator that fires it has.

### If a run is still going at the next tick

A schedule never has two of its own runs going at once. A tick that comes due while the schedule's last run hasn't finished starts nothing, and isn't made up later. The schedule waits for its next tick.

Only the schedule's own runs count. Runs you start yourself, or runs of another schedule, don't hold it back.

### If the orchestrator was down

Ticks missed while no orchestrator was running start **one** run when it is back, not one per missed tick. The schedule then carries on from now.

## Requests that are refused

A request that could never be a schedule throws an `InvalidScheduleError`, and nothing changes: a cron that can't be read or never fires, an `at` in the past, both `cron` and `at`, neither, or an empty name.

<<< @/samples/schedules.ts#invalid

A workflow the engine doesn't have throws an `UnknownWorkflowError`.

## A schedule that can't start its run

If the workflow has a [concurrency group](./concurrency) and its key function throws for the schedule's input, no run can be started. The engine checks this when you create or update the schedule, and refuses the input. If it starts happening later, after a change to the workflow's code, the error is saved on the schedule as `lastError`, the schedule is tried again on every round, and the other schedules fire as usual.

## Watch out for

- **Times are UTC, and to the minute.** There are no time zones and no seconds.
- **A run starts up to `sweepIntervalMs` after its minute,** never before.
- **Without an orchestrator running, no schedule fires.**
- **An orchestrator only fires schedules of the workflows it was given.** A schedule of a workflow it doesn't know is left alone.
