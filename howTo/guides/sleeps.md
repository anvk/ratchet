# Sleeps

`ctx.sleep` makes a run wait for an amount of time. No worker, process or connection is held while it waits, so a run can sleep for a second or for a month.

## Sleep in a workflow

<<< @/samples/sleeps.ts#sleep

`ctx.sleep(name, ms)` takes:

| Argument | What it is                                                   |
| -------- | ------------------------------------------------------------ |
| `name`   | The sleep's name. Used once in a run, like a step's name     |
| `ms`     | How long to wait, in milliseconds. A whole number, 0 or more |

## What the engine does

1. The workflow asks for the sleep. The engine saves the moment it will be over, counted from now by the database's clock.
2. The run is put aside. Workers go on with other work.
3. When the moment comes, a worker runs the workflow again. The sleep is over, and the function carries on from the next line.

A sleep survives everything a run survives: every process can restart during it, and it still ends at the same moment.

## Sleep more than once

Each sleep needs its own name. In a loop, put the counter in the name:

<<< @/samples/sleeps.ts#loop

## Do something while sleeping

A sleep is a promise like a step, so steps asked for beside it run while it waits:

```ts
await Promise.all([
  ctx.sleep("cool-down", 60_000),
  ctx.step("write-audit-log", () => writeAuditLog(order)),
]);
```

## Watch out for

- **A sleep is never shorter than asked, and can be a little longer.** It ends up to `relayIntervalMs` after its moment, 100ms by default.
- **A sleep can't be cut short.** Its length is fixed when the workflow asks for it. To wait for something that may come early, use a [signal](./signals), which has a time limit.
- **A sleep can't be a time limit on a step.** `Promise.race` isn't supported. Use the step's own `timeoutMs`.
- **A sleeping run keeps its slot** in a [concurrency group](./concurrency), and the runs behind it wait.
- **Without an orchestrator running, sleeps end late.** Workers then find them on their own look, every 30 seconds.
