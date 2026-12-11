import { UnknownWorkflowError } from "@ratchet/engine";
import { engine } from "./engine.ts";

// #region start
export async function placeOrder(orderId: string) {
  return engine.startRun({
    workflow: "order",
    input: { orderId, amountCents: 4200 },
    // A second request for the same order starts nothing and gets this run's id.
    idempotencyKey: `order-${orderId}`,
  });
}
// #endregion start

// #region read
export async function describe(runId: string) {
  const run = await engine.getRun(runId);
  if (run === null) return "No such run";

  if (run.status === "succeeded") return `Done: ${JSON.stringify(run.output)}`;
  if (run.status === "failed") return `Failed (${run.failureReason}): ${run.error}`;

  const current = run.steps.find((step) => step.finishedAt === null);
  return `${run.status}, now on ${current?.name ?? "nothing yet"}`;
}
// #endregion read

// #region unknown
export async function startByName(workflow: string) {
  try {
    return await engine.startRun({ workflow });
  } catch (err) {
    if (err instanceof UnknownWorkflowError) return null;
    throw err;
  }
}
// #endregion unknown
