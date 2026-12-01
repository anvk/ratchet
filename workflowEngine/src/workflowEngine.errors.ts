/**
 * Thrown into a workflow function, where it asked for the step, when that step
 * has failed. The function may catch it and carry on. The message is the
 * step's own error.
 */
export class StepFailedError extends Error {
  override name = "StepFailedError";
  readonly step: string;

  constructor({ step, message }: { step: string; message: string }) {
    super(message);
    this.step = step;
  }
}

/** Thrown by startRun for a name that isn't one of the engine's workflows. No run is created. */
export class UnknownWorkflowError extends Error {
  override name = "UnknownWorkflowError";
  readonly workflow: string;

  constructor(workflow: string) {
    super(`Unknown workflow: ${workflow}`);
    this.workflow = workflow;
  }
}
