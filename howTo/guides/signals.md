# Signals

A signal lets something outside a run tell it something: a manager approved, a payment arrived, a file finished uploading. The workflow waits for the signal by name, and you send it with `engine.sendSignal`.

## Wait for a signal

<<< @/samples/signals.ts#wait

`ctx.waitForSignal(name, { timeoutMs })` takes:

| Argument    | What it is                                                                 |
| ----------- | -------------------------------------------------------------------------- |
| `name`      | The signal's name. It is also the wait's name, so it is used once in a run |
| `timeoutMs` | How long to wait before giving up. Required, so every wait ends            |

It returns:

- **`{ payload }`** when a signal came. The payload is whatever the sender passed.
- **`null`** when the time ran out first.

The type you give it, `waitForSignal<Approval>`, is your description of the payload. The engine doesn't check it.

## Send a signal

From anywhere that has the engine, such as your API:

<<< @/samples/sendSignal.ts#send

`engine.sendSignal({ runId, name, payload })`:

- Returns **`true`** when the signal was saved for the run.
- Returns **`false`**, saving nothing, when the run has finished or doesn't exist.
- Throws when `name` is empty.

The payload is saved as JSON. You need the run's id to send a signal, so keep the id that `startRun` returned next to the thing it is about, such as the expense.

## What the engine does

1. The workflow asks to wait. The engine saves the wait and the moment it gives up, and puts the run aside. No worker is held.
2. `sendSignal` saves the signal and marks the run as having work.
3. A worker runs the workflow again. The wait returns the payload, and the function carries on.

The answer is saved once. On every later replay the wait returns the same thing.

### A signal that comes early is kept

A signal sent before the workflow asks for it isn't lost. It is saved, and the wait returns it at once when the workflow gets there. So the sender doesn't have to know how far the run has got.

### If two signals are sent

A wait takes the oldest signal with its name. A second signal with the same name stays saved and unread, unless the workflow has another wait for that name.

## Wait more than once

A wait's name is used once in a run. To wait for the same kind of thing again, give each wait its own name, and send the signal under that name:

<<< @/samples/signals.ts#twice

The sender then sends `approval-manager` and later `approval-finance`.

## Time limits

Every wait has one. When it passes, the wait returns `null`, and that answer is final: a signal that arrives afterwards isn't taken by that wait.

Decide what `null` means for your workflow: remind someone and wait again under a new name, take a default, or stop.

## Watch out for

- **A waiting run keeps its slot** in a [concurrency group](./concurrency), and the runs behind it wait.
- **A signal isn't instant.** The run carries on up to `relayIntervalMs` after it is sent, 100ms by default.
- **Nothing reports a signal that no wait takes.** A signal with a misspelled name is saved and never read.
- **`sendSignal` doesn't tell you the workflow acted on it,** only that it was saved. Read the run with `engine.getRun` to see what happened.
