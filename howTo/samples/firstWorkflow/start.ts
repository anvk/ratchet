import { setTimeout as sleep } from "node:timers/promises";
import { engine } from "./engine.ts";

const runId = await engine.startRun({
  workflow: "welcome",
  input: { name: process.argv[2] ?? "Ada" },
});
console.log(`Started run ${runId}`);

// Read the run back until it has finished.
let run = await engine.getRun(runId);
while (run && run.finishedAt === null) {
  await sleep(500);
  run = await engine.getRun(runId);
}

console.log(`The run ${run?.status}:`, run?.output);
for (const step of run?.steps ?? []) {
  console.log(`  ${step.name}: ${step.status} on attempt ${step.attempt}`);
}

await engine.close();
