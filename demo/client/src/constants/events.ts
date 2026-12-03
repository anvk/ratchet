import type { PillTone } from "../components/Pill";

/**
 * The colour of each event type in a run's history: green for successes, red
 * for failures, blue for work starting (including a failed run resumed, and a
 * run given its group's slot), amber for a step that will run again (a retry,
 * or a lease lost by a silent worker), and grey for waiting, for steps that
 * were skipped, for a run that was cancelled and for a schedule's tick that
 * started nothing. Unknown types show grey.
 */
export const EVENT_TONES: Record<string, PillTone> = {
  run_queued: "grey",
  run_waiting: "grey",
  run_admitted: "blue",
  run_started: "blue",
  run_succeeded: "green",
  run_failed: "red",
  run_redriven: "blue",
  run_cancelled: "grey",
  schedule_tick_skipped: "grey",
  step_ready: "grey",
  step_claimed: "blue",
  step_succeeded: "green",
  step_failed: "red",
  step_skipped: "grey",
  step_lease_expired: "amber",
  step_retry_scheduled: "amber",
};
