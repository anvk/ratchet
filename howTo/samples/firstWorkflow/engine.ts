import { createWorkflowEngine } from "@ratchet/engine";
import { createPostgresMessageBroker } from "@ratchet/engine/messageBrokers/postgres";
import { createPostgresStore } from "@ratchet/engine/postgres";
import welcome from "./welcome.ts";

export const engine = createWorkflowEngine({
  workflows: [welcome],
  store: createPostgresStore(), // connects to DATABASE_URL
  messageBroker: createPostgresMessageBroker(),
  // How long one attempt of a step may take.
  settings: { timeoutMs: 60_000 },
});
