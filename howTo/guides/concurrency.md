# Concurrency groups

Some runs mustn't overlap: two payments from one account, two imports into one table. A concurrency group makes such runs take turns.

## Put runs in a group

<<< @/samples/concurrency.ts#group

`concurrency` takes:

| Field   | What it is                                                                               |
| ------- | ---------------------------------------------------------------------------------------- |
| `key`   | A function from the run's input to the group's name. Runs with the same key form a group |
| `limit` | How many runs of a group may be in progress at once                                      |

## What the engine does

1. `startRun` works out the run's key from its input.
2. If the group has a free slot, the run starts as usual.
3. If not, the run waits. It stays `queued`, its code doesn't run, and it has no steps.
4. When a run of the group finishes, however it finishes, its slot goes to the group's oldest waiting run.

A group never has more runs in progress than its limit, however many start or finish at the same moment. Runs of different groups never wait for each other.

## More than one at a time, or none

<<< @/samples/concurrency.ts#optional

- A **`limit`** above 1 lets that many runs of a group go at once.
- A **`key`** that returns `null` puts the run in no group. It never waits.

## Watch out for

- **A run holds its slot until it finishes,** also while it sleeps or waits for a signal. A run that waits a week for an approval blocks its group for a week. A run as a whole has no time limit.
- **A group is its key, and nothing else.** Two workflows that produce the same key share one group. Put the workflow's name in the key if you don't want that: `` `payment:${input.accountId}` ``.
- **A run keeps the key and limit it started with.** Changing a workflow's `concurrency` affects new runs only.
- **A key function that throws starts no run.** `startRun` throws its error.
- **A cancelled run gives up its slot at once.** A run that is [resumed](./cancel#resume-a-run) goes to the back of the line.
