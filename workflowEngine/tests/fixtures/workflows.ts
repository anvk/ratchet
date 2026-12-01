import { defineWorkflow } from "../../src/index.ts";

interface PipelineInput {
  /** Name of the step that should throw. */
  failAt?: string;
}

/** Three steps, each adding one to the previous step's output. */
export const pipeline = defineWorkflow<PipelineInput>({
  name: "pipeline",
  version: "1",
  async run(ctx) {
    /** A step that fails if input.failAt names it, and otherwise adds one to `to`. */
    const add = (name: string, to: number) =>
      ctx.step(name, (step) => {
        if (ctx.input.failAt === name) throw new Error(`${name} failed`);
        return { total: to + 1, idempotencyKey: step.idempotencyKey };
      });
    const first = await add("first", 0);
    const second = await add("second", first.total);
    return add("third", second.total);
  },
});

/** The workflows the test workers know. */
export const workflows = [pipeline];
