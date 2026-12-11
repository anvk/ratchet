# Leases and time limits

Two different clocks protect a step. A **lease** notices a worker that has disappeared. A **time limit** stops an attempt that is taking too long. This page explains both and how to set them.

## Leases

### The problem

A worker takes a step and then its machine dies. Nothing tells the engine. Without a lease, the step would stay "running" forever and its run would never finish.

### How a lease works

1. A worker claims a step. The step is now that worker's for `leaseMs`, 30 seconds by default.
2. While the step runs, the worker sends a **heartbeat** every third of the lease. Each heartbeat pushes the lease forward by a full `leaseMs`.
3. If the worker dies or freezes, the heartbeats stop and the lease runs out.
4. The orchestrator checks for expired leases every `sweepIntervalMs`, 1 second by default. It makes the step ready again, and another worker takes it as the next attempt.

So a step can run for hours on a 30-second lease, as long as its worker keeps answering. The lease is not a limit on how long the step takes. It is how long a worker may be silent.

### What happens to the old worker

If the first worker was only frozen and wakes up, it no longer owns the step:

- Its next heartbeat is refused, and the step's `abortSignal` fires.
- Its result is refused. Only the worker that holds the step can save one.

A step that keeps losing its worker until its attempts run out fails with the reason `lost_worker`.

### Set a lease

For one step:

<<< @/samples/leases.ts#lease

For every step that doesn't set its own:

```ts
settings: { timeoutMs: 60_000, leaseMs: 60_000 }
```

### Choosing a lease

- **Shorter** means a dead worker's step is picked up sooner.
- **Longer** means a worker that is briefly stuck, on a slow database or a busy machine, doesn't lose its step for nothing.

The default of 30 seconds suits steps that mostly wait on other services. Raise it for a step that does heavy work without pausing, as below.

::: warning A step that doesn't pause can't send heartbeats
Heartbeats are timers inside the worker. A step that computes for a long time without an `await` blocks them. If it blocks for longer than its lease, the engine takes it for lost and runs it again on another worker. Give such a step a `leaseMs` longer than the work takes.
:::

## Time limits

### How a time limit works

Every attempt of a step may take `timeoutMs` at most. When that time passes:

1. The step's `abortSignal` fires.
2. The engine stops waiting for the attempt. It fails like one that threw, so it is [retried](./retries) if the step has attempts left.
3. Whatever the attempt returns or throws later is thrown away.

### Set a time limit

For one step:

<<< @/samples/leases.ts#timeout

For every step that doesn't set its own, with the engine's `timeoutMs`. This one setting has no default: you must choose it.

```ts
settings: {
  timeoutMs: 60_000;
}
```

### Stop the work, not only the waiting

The engine can't force your code to stop. It can only tell it, through `step.abortSignal`. Pass the signal to whatever does the waiting, such as `fetch`, so the work really stops:

```ts
await ctx.step("fetch-report", (step) => fetch(url, { signal: step.abortSignal }));
```

A step that ignores the signal carries on in its worker, beside whatever the worker does next. Its result isn't saved either way.

## Lease or time limit?

|                  | Lease (`leaseMs`)               | Time limit (`timeoutMs`)         |
| ---------------- | ------------------------------- | -------------------------------- |
| Protects against | A worker that died or froze     | An attempt that takes too long   |
| Counted from     | The last heartbeat              | The start of the attempt         |
| Who notices      | The orchestrator                | The worker running the step      |
| Then             | The step goes to another worker | The attempt fails and is retried |
| Default          | 30 seconds                      | None: you must set it            |

## Watch out for

- **Without an orchestrator running, no lost step is recovered.** A step whose worker died stays `running` until an orchestrator is back.
- **A step that blocks the process also blocks its own time limit,** which is a timer too.
- **A lost step is found up to `leaseMs` plus `sweepIntervalMs` after its worker died.**
