import { defineWorkflow } from "@ratchet/engine";
import { sendEmail } from "./services.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

// #region sleep
export const trial = defineWorkflow<{ email: string }>({
  name: "trial",
  version: "1",
  async run(ctx) {
    const { email } = ctx.input;

    await ctx.step("send-welcome", () => sendEmail({ to: email, subject: "Welcome" }));

    // No worker is held for these three days.
    await ctx.sleep("wait-three-days", 3 * DAY_MS);

    await ctx.step("send-tips", () => sendEmail({ to: email, subject: "Three tips" }));
  },
});
// #endregion sleep

// #region loop
export const reminders = defineWorkflow<{ email: string }>({
  name: "reminders",
  version: "1",
  async run(ctx) {
    for (let day = 1; day <= 3; day++) {
      // A name is used once in a run, so the counter goes in the name.
      await ctx.sleep(`wait-day-${day}`, DAY_MS);
      await ctx.step(`remind-day-${day}`, () =>
        sendEmail({ to: ctx.input.email, subject: `Reminder ${day}` }),
      );
    }
  },
});
// #endregion loop
