# Replace the message broker

The message broker is how the orchestrator tells workers "there is work". The engine ships with one built on Postgres `LISTEN`/`NOTIFY`. This page is about using something else: Redis, NATS, a queue you already run.

It is a small job. A message broker has three methods.

## When to replace it

- Your processes reach Postgres through a pooler that hands out connections per transaction. `LISTEN` doesn't work through one.
- You already run something that carries messages, and would like one less long-lived Postgres connection per process.
- You are testing in one process and want no network at all.

## What a message broker does

```
store ──saved messages──▶ orchestrator ──publish──▶ message broker ──▶ every worker
```

Only the orchestrator publishes, and only workers subscribe. There are two messages:

| Message                            | Meaning                                                                |
| ---------------------------------- | ---------------------------------------------------------------------- |
| `{ type: "work_ready" }`           | There may be a run to advance or a step to claim. It doesn't say which |
| `{ type: "run_cancelled", runId }` | This run was cancelled while a worker was running one of its steps     |

A message is a **hint, never an instruction**. A worker that gets one asks the store, and the store decides. That makes the job forgiving:

- **A message may arrive twice.** The second finds nothing to do.
- **A message may arrive with nothing behind it.** Same.
- **A message may be lost.** An idle worker looks for work by itself every 30 seconds, and a worker running a step hears of a cancel at its next heartbeat. So a lost message makes work late, never stuck.

## The interface

```ts
interface MessageBroker {
  publish(message: EngineMessage): Promise<void>;
  subscribe(listener: (message: EngineMessage) => void): Promise<void>;
  close(): Promise<void>;
}
```

| Method      | What it must do                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `publish`   | Send the message to every subscriber, in this process and in others. **Throw if it couldn't be sent** |
| `subscribe` | Call the listener for each message published from now on, until `close`                               |
| `close`     | Release connections                                                                                   |

The one rule with teeth is in `publish`: throw on failure. The orchestrator only removes a saved message once `publish` has returned, so a throw keeps the message for the next try.

## The smallest one

This one works inside a single process. It is enough for tests, and it shows the whole shape:

<<< @/samples/extend/memoryMessageBroker.ts

## One that crosses processes

For a real one, replace the `Set` with your system's publish and subscribe. The steps are the same whatever you use:

1. **`publish`:** turn the message into text with `JSON.stringify` and publish it on one fixed channel or topic. Let a failure throw.
2. **`subscribe`:** on the first call, subscribe to that channel. For each message that arrives, `JSON.parse` it and call every listener.
3. **Every worker must get every message.** Use publish and subscribe, where each subscriber gets a copy. Don't use a work queue where one consumer takes each message: then only one worker would hear.
4. **After a lost connection, reconnect and tell your listeners `{ type: "work_ready" }` yourself.** You can't know what was published while you were away, and this makes workers look.
5. **`close`:** unsubscribe and disconnect.

Messages don't need to be kept for subscribers that are away, and they don't need to arrive in order.

## Use it

```ts
import { createWorkflowEngine } from "@ratchet/engine";
import { createPostgresStore } from "@ratchet/engine/postgres";
import { createMyMessageBroker } from "./myMessageBroker.ts";

export const engine = createWorkflowEngine({
  workflows,
  store: createPostgresStore(),
  messageBroker: createMyMessageBroker(),
  settings: { timeoutMs: 60_000 },
});
```

Every process must use the same kind of message broker, pointed at the same place.

## Check it

1. Start one orchestrator and two workers as separate processes.
2. Start a run. A worker should pick it up within about `relayIntervalMs`, 100ms by default. If it takes close to 30 seconds, messages aren't arriving and the worker found the run on its own look.
3. Cancel a run while a long step is running. The step's `abortSignal` should fire at once.
4. Stop your message system for a moment and start it again. Work should carry on without restarting anything.

## Watch out for

- **The in-memory one doesn't cross processes.** With separate worker and orchestrator processes, workers would only ever find work on their 30-second look.
- **The message broker isn't where work is kept.** Messages are saved in the store first and only passed through the broker. You never need a durable queue here.
