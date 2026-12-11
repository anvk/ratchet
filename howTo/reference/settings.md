# Settings

Everything `createWorkflowEngine` takes in `settings`. Only `timeoutMs` is required.

<<< @/samples/engine.ts#settings

## Steps

What a step gets when it doesn't set its own. A step sets its own in `ctx.step(name, fn, options)`.

| Setting        | Default  | What it is                                                                          | A step can set its own |
| -------------- | -------- | ----------------------------------------------------------------------------------- | ---------------------- |
| `timeoutMs`    | Required | How long one attempt may take. See [time limits](../guides/leases#time-limits)      | Yes                    |
| `leaseMs`      | 30000    | How long a worker may go without a heartbeat. See [leases](../guides/leases#leases) | Yes                    |
| `maxAttempts`  | 3        | How many times a step may run, counting the first. See [Retries](../guides/retries) | Yes                    |
| `backoffMs`    | 1000     | The wait before the first retry. It doubles for each one after                      | Yes                    |
| `maxBackoffMs` | 30000    | The longest a retry ever waits                                                      | No                     |

## Workers

| Setting          | Default  | What it is                                                                            |
| ---------------- | -------- | ------------------------------------------------------------------------------------- |
| `claimOrder`     | `sticky` | How a worker chooses its next step. See below                                         |
| `closeTimeoutMs` | 30000    | How long a stopping process waits for the step it is on                               |
| `errorBackoffMs` | 1000     | How long a worker waits after an unexpected error, such as a lost database connection |

### Claim order

| Value              | What a worker takes next                                                                |
| ------------------ | --------------------------------------------------------------------------------------- |
| `sticky`           | The next step of the run it just worked on, so a run goes start to finish on one worker |
| `fair`             | The step that has been ready the longest, so runs take turns and move forward together  |
| `oldest-run-first` | A step from the oldest run                                                              |

It is a preference, never a requirement: a worker with nothing preferred takes whatever is ready. Restart workers after changing it.

## The orchestrator

| Setting           | Default | What it is                                                                                                   |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `relayIntervalMs` | 100     | How often it tells workers about new work. A worker hears of work, a signal or a cancel up to this long late |
| `sweepIntervalMs` | 1000    | How often it recovers lost steps, starts due scheduled runs and deletes old runs                             |
| `retentionMs`     | Off     | How long a finished run is kept. See [Delete old runs](../guides/retention)                                  |

## Timing, all together

| What                                 | How late it can be                               |
| ------------------------------------ | ------------------------------------------------ |
| A worker hearing of new work         | `relayIntervalMs`                                |
| A sleep ending, or a wait giving up  | `relayIntervalMs` after its moment, never before |
| A scheduled run starting             | `sweepIntervalMs` after its minute               |
| A dead worker's step being recovered | `leaseMs` plus `sweepIntervalMs`                 |
| Any of these, with a lost message    | 30 seconds: an idle worker's own look            |
