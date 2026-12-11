# Delete old runs

By default the engine keeps every run forever. Set `retentionMs` and it deletes runs once they have been finished for that long.

## Turn it on

```ts
const DAY_MS = 24 * 60 * 60 * 1000;

createWorkflowEngine({
  // ...
  settings: {
    timeoutMs: 60_000,
    retentionMs: 30 * DAY_MS,
  },
});
```

`retentionMs` is a whole, positive number of milliseconds. It has no default: an engine not given one deletes nothing.

## What the engine does

The **orchestrator** does the deleting, on the same round as its other jobs, every `sweepIntervalMs`.

- **Only finished runs are deleted:** succeeded, failed or cancelled, and finished longer ago than `retentionMs`.
- **A run goes with everything it has:** its steps, events and signals.
- **The oldest go first,** up to a thousand a round, so a large backlog is cleared over several rounds without one long delete.
- **A run that hasn't finished is never deleted,** however old it is: queued, running, sleeping or waiting.

## Watch out for

- **A deleted run is gone.** It can't be read or resumed.
- **Its idempotency key is free again.** A request with the same key starts a new run. Keep runs at least as long as a request could be repeated.
- **A resumed run is kept until it finishes again,** and then for `retentionMs` more.
- **An orchestrator only deletes runs of the workflows it was given.**
- **The setting belongs to the orchestrator's process.** Setting it only where workers or your API create the engine does nothing.
