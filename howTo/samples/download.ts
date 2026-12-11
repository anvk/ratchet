import { defineWorkflow } from "@ratchet/engine";
import { fetchReport } from "./services.ts";

// #region abort
export const download = defineWorkflow<{ url: string }>({
  name: "download",
  version: "1",
  async run(ctx) {
    // When the run is cancelled, step.abortSignal fires and the request stops.
    return ctx.step("fetch", (step) => fetchReport(ctx.input.url, step.abortSignal));
  },
});
// #endregion abort
