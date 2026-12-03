import { closeOnSignals, createWorkflowEngine } from "../../src/index.ts";
import { createPostgresStore } from "../../src/stores/postgres/index.ts";
import { workflows } from "./workflows.ts";

const engine = createWorkflowEngine({
  workflows,
  store: createPostgresStore(),
  // Short, so tests don't spend their time waiting for a worker to look.
  settings: { timeoutMs: 60_000, pollMs: 5 },
});

closeOnSignals(engine);
await engine.runWorker({ workerId: process.env.WORKER_ID });
await engine.close();
