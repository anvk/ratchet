import type { WorkflowStore } from "../src/index.ts";

/**
 * An in-memory WorkflowStore for tests that need no database. It hands out
 * `claims` claims of `workflow`/`step` (the step's name, defaulting to the
 * workflow's), then none, and records everything the engine does with them.
 */
export function fakeStore({
  workflow,
  step = workflow,
  claims = 1,
}: {
  workflow: string;
  step?: string;
  claims?: number;
}) {
  const calls = {
    claims: 0,
    completed: 0,
    closed: 0,
    /** The output of each completeStep call, in order. */
    outputs: [] as unknown[],
    /** The error of each failStep call, in order. */
    failures: [] as string[],
  };
  const store: WorkflowStore = {
    syncWorkflows: async () => {},
    startRun: async () => "run",
    advanceRun: async () => false,
    async claimStep({ workerId }) {
      if (calls.claims === claims) return null;
      calls.claims++;
      return {
        stepRunId: `step-run-${calls.claims}`,
        stepName: step,
        workerId,
        runId: "run",
        workflow,
        input: {},
        saved: { [step]: { status: "open" } },
      };
    },
    completeStep: async ({ output }) => {
      calls.completed++;
      calls.outputs.push(output);
      return { completed: true, next: null };
    },
    failStep: async ({ error }) => {
      calls.failures.push(error);
      return { recorded: true };
    },
    close: async () => {
      calls.closed++;
    },
  };
  return { store, calls };
}
