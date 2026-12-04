import { closeOnSignals, createWorkflowEngine } from "../../src/index.ts";
import { createPostgresMessageBroker } from "../../src/messageBrokers/postgres/index.ts";
import { createPostgresStore } from "../../src/stores/postgres/index.ts";
import { scheduledWorkflows, workflows } from "./workflows.ts";

const engine = createWorkflowEngine({
  workflows: [...workflows, ...scheduledWorkflows],
  store: createPostgresStore(),
  messageBroker: createPostgresMessageBroker(),
  settings: { timeoutMs: 60_000 },
});

closeOnSignals(engine);
await engine.runWorker({ workerId: process.env.WORKER_ID });
await engine.close();
