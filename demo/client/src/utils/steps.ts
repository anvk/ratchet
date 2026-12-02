import type { OutlineStep, Step } from "@ratchet/api/types";
import type { StepDisplayStatus } from "../constants/statuses";

/**
 * How a step's status reads in the dashboard. A step waiting to retry is
 * `ready` in the database, but it has already run at least once, which a
 * first-time `ready` step hasn't, so it shows as "retrying".
 */
export function stepDisplayStatus(step: Pick<Step, "status" | "attempt">): StepDisplayStatus {
  return step.status === "ready" && step.attempt > 0 ? "retrying" : step.status;
}

/**
 * One card on a run's diagram: a step as the workflow's outline describes it,
 * with what the run has saved for it, if the run has reached it.
 */
export interface DiagramStep extends OutlineStep {
  /** Undefined for a step in the outline that the run hasn't asked for. */
  step?: Step;
}

/**
 * The cards for a run's diagram. Every step in the outline gets one, reached
 * or not, so the whole workflow is drawn from the start. A step the run asked
 * for that the outline doesn't describe is still shown, after the step the run
 * asked for before it: the outline is written by hand and can be out of date,
 * and what really ran must never be hidden.
 */
export function diagramSteps({
  outline,
  steps,
}: {
  outline: OutlineStep[];
  steps: Step[];
}): DiagramStep[] {
  const described = new Set(outline.map((step) => step.name));
  const cards: DiagramStep[] = outline.map((card) => ({
    ...card,
    step: steps.find((step) => step.name === card.name),
  }));
  for (const [i, step] of steps.entries()) {
    if (described.has(step.name)) continue;
    cards.push({
      name: step.name,
      title: step.title,
      description: step.description,
      after: i > 0 ? [steps[i - 1].name] : [],
      step,
    });
  }
  return cards;
}

/**
 * How far each step is from the start: 0 for a step that follows nothing, else
 * one more than the furthest step it follows. Steps at the same depth are drawn
 * in one column.
 */
export function stepDepths(steps: Pick<OutlineStep, "name" | "after">[]): Map<string, number> {
  const depths = new Map<string, number>();
  const depthOf = (step: Pick<OutlineStep, "name" | "after">): number => {
    const known = depths.get(step.name);
    if (known !== undefined) return known;
    // Set first, so steps that follow each other in a circle can't loop for ever.
    depths.set(step.name, 0);
    const earlier = step.after.map((name) => steps.find((s) => s.name === name));
    const depth = Math.max(-1, ...earlier.map((s) => (s ? depthOf(s) : -1))) + 1;
    depths.set(step.name, depth);
    return depth;
  };
  for (const step of steps) depthOf(step);
  return depths;
}

/** What to say about a step in the outline that the run hasn't asked for. */
export function unreachedLabel(runFinished: boolean) {
  return runFinished ? "Not run" : "Not reached yet";
}
