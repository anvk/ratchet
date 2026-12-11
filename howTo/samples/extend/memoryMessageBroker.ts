import type { EngineMessage, MessageBroker } from "@ratchet/engine";

/**
 * A message broker for one process: it hands each message straight to the
 * subscribers in the same process. Enough for a test, or for an app that runs
 * its workers and its orchestrator together.
 */
export function createMemoryMessageBroker(): MessageBroker {
  const subscribers = new Set<(message: EngineMessage) => void>();

  return {
    async publish(message) {
      for (const subscriber of subscribers) subscriber(message);
    },
    async subscribe(listener) {
      subscribers.add(listener);
    },
    async close() {
      subscribers.clear();
    },
  };
}
