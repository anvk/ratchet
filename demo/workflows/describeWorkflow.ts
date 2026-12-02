import type { WorkflowLabels } from "@ratchet/api/types";
import { defineWorkflow, type WorkflowDefinition } from "@ratchet/engine";

/** The text the dashboard shows for a workflow or one of its steps. */
type Labelled = { title: string; description: string };

/** A step's text, and the steps it follows, for the dashboard's diagram. */
type DescribedStep = Labelled & {
  /** Names of the steps this one follows. Left out for a step that starts the workflow. */
  after?: string[];
};

/**
 * A workflow definition that also carries what the dashboard shows: a title
 * and description for the workflow, and for each step its code asks for, by the
 * step's name, its text and the steps it follows.
 */
export type DescribedWorkflow<Input> = WorkflowDefinition<Input> &
  Labelled & { steps: Record<string, DescribedStep> };

/** Throws if a step follows one that isn't described, or the steps follow each other in a circle. */
function assertOutline({ name, steps }: { name: string; steps: Record<string, DescribedStep> }) {
  for (const [step, { after = [] }] of Object.entries(steps)) {
    for (const earlier of after) {
      if (!Object.hasOwn(steps, earlier)) {
        throw new Error(`Workflow ${name}: step ${step} follows ${earlier}, which isn't described`);
      }
    }
  }
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (step: string) => {
    if (done.has(step)) return;
    if (visiting.has(step)) throw new Error(`Workflow ${name}: step ${step} follows itself`);
    visiting.add(step);
    for (const earlier of steps[step].after ?? []) visit(earlier);
    visiting.delete(step);
    done.add(step);
  };
  for (const step of Object.keys(steps)) visit(step);
}

/**
 * Defines a workflow for the engine and collects what the dashboard shows for
 * it. The definition handed to the engine carries none of it.
 *
 * The engine doesn't know these steps. They are the app's own description of
 * the names its code uses and the order they come in, written by hand next to
 * the code, so the dashboard can draw the workflow. Nothing checks it against
 * what the code does: a step with no description is still shown, by its name.
 */
export function describeWorkflow<Input = unknown>({
  title,
  description,
  steps,
  ...workflow
}: DescribedWorkflow<Input>): { definition: WorkflowDefinition<Input>; labels: WorkflowLabels } {
  assertOutline({ name: workflow.name, steps });
  return {
    definition: defineWorkflow<Input>(workflow),
    labels: { title, description, steps },
  };
}
