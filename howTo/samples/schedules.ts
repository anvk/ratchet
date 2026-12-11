import { InvalidScheduleError } from "@ratchet/engine";
import { engine } from "./engine.ts";

// #region cron
export async function scheduleNightlyReport() {
  // Every day at 02:30 UTC.
  const created = await engine.schedules.create({
    workflow: "report",
    name: "nightly",
    cron: "30 2 * * *",
    input: { url: "https://example.com/sales.csv", images: [] },
  });
  // False means the workflow already has a schedule with this name.
  return created;
}
// #endregion cron

// #region once
export async function scheduleLaunchEmail() {
  await engine.schedules.create({
    workflow: "trial",
    name: "launch-day",
    at: new Date("2030-01-15T09:00:00Z"),
    input: { email: "team@example.com" },
  });
}
// #endregion once

// #region change
export async function changeNightlyReport() {
  // A new cron takes effect from now.
  await engine.schedules.update({ workflow: "report", name: "nightly", cron: "0 4 * * *" });

  // A paused schedule starts nothing. Resuming continues from the next tick.
  await engine.schedules.pause({ workflow: "report", name: "nightly" });
  await engine.schedules.resume({ workflow: "report", name: "nightly" });

  // The runs it started stay.
  await engine.schedules.delete({ workflow: "report", name: "nightly" });
}
// #endregion change

// #region list
export async function printSchedules() {
  for (const schedule of await engine.schedules.list()) {
    const state = schedule.pausedAt ? "paused" : `next at ${schedule.nextFireAt?.toISOString()}`;
    console.log(`${schedule.workflow}/${schedule.name}: ${schedule.cron ?? "once"}, ${state}`);
    if (schedule.lastError) console.log(`  can't start: ${schedule.lastError}`);
  }
}
// #endregion list

// #region invalid
export async function createFromForm(cron: string) {
  try {
    await engine.schedules.create({ workflow: "report", name: "custom", cron });
    return "Saved";
  } catch (err) {
    if (err instanceof InvalidScheduleError) return err.message;
    throw err;
  }
}
// #endregion invalid
