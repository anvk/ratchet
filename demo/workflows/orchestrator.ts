import { closeOnSignals } from "@ratchet/engine";
import { engine } from "./engine.ts";

closeOnSignals(engine);
// The orchestrator starts scheduled runs, so the workflows must be saved first.
await engine.sync();
await engine.runOrchestrator();
await engine.close();
