import { defineWorkflow } from "@ratchet/engine";
import { fetchReport, resizeImages } from "./services.ts";

interface ReportInput {
  url: string;
  images: string[];
}

export const report = defineWorkflow<ReportInput>({
  name: "report",
  version: "1",
  async run(ctx) {
    const { url, images } = ctx.input;

    // #region timeout
    // One attempt may take 10 seconds. Past that, step.abortSignal fires, which
    // stops the request, and the attempt fails like one that threw.
    const text = await ctx.step("fetch-report", (step) => fetchReport(url, step.abortSignal), {
      timeoutMs: 10_000,
    });
    // #endregion timeout

    // #region lease
    // Heavy work that doesn't pause can't send heartbeats, so give it a lease
    // longer than the work takes.
    const resized = await ctx.step("resize-images", () => resizeImages(images), {
      leaseMs: 120_000,
      timeoutMs: 300_000,
    });
    // #endregion lease

    return { length: text.length, resized };
  },
});
