import type { StepDefaults } from "./workflowEngine.types.ts";

/** Throws if a name appears more than once. `what` labels the error message. */
export function assertUnique(names: string[], what: string) {
  const duplicate = names.find((name, i) => names.indexOf(name) !== i);
  if (duplicate) throw new Error(`Duplicate ${what}: ${duplicate}`);
}

/** The parts of an engine's settings that apply to steps which don't set their own. */
export function stepDefaults(settings: StepDefaults): StepDefaults {
  return { leaseMs: settings.leaseMs };
}
