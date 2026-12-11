import { engine } from "./engine.ts";
import type { Approval } from "./signals.ts";

// #region send
export async function approve(runId: string) {
  const sent = await engine.sendSignal({
    runId,
    name: "approval",
    payload: { approved: true, by: "dana" } satisfies Approval,
  });
  // False means the run has already finished, or there is no such run.
  if (!sent) console.log("That expense is no longer waiting");
}
// #endregion send
