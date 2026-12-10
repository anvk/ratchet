import { defineWorkflow } from "@ratchet/engine";

export interface WelcomeInput {
  name: string;
}

export default defineWorkflow<WelcomeInput>({
  name: "welcome",
  version: "1",
  async run(ctx) {
    const { name } = ctx.input;

    const greeting = await ctx.step("write-greeting", () => `Hello, ${name}!`);

    const sentAt = await ctx.step("send-greeting", (step) => {
      // Fails the first time, to show a retry.
      if (step.attempt === 1) throw new Error("The mail server didn't answer");
      console.log(greeting);
      return new Date().toISOString();
    });

    return { greeting, sentAt };
  },
});
