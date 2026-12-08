import { closeOnSignals } from "@ratchet/engine";
import { engine } from "./engine.ts";

closeOnSignals(engine); // Ctrl+C: finish the step it is on, then exit
await engine.runWorker();
await engine.close();
