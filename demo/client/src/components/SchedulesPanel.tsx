import { Fragment } from "react";
import type { ScheduleInfo, ScheduleRef } from "@ratchet/api/types";
import { usePauseSchedule } from "../hooks/mutations/usePauseSchedule";
import { useResumeSchedule } from "../hooks/mutations/useResumeSchedule";
import { CELL_CLASSES } from "../constants/table";
import { Age } from "./Age";
import { Button } from "./Button";
import { ErrorMessage } from "./ErrorMessage";
import { Panel } from "./Panel";
import { Pill } from "./Pill";
import { Until } from "./Until";

/**
 * The workflows' schedules and when each next fires, with a button to pause or
 * resume each. A schedule that can't start its run says why. A schedule's name
 * is a button that shows only the runs it started.
 */
export function SchedulesPanel({
  schedules,
  selected,
  onSelect,
}: {
  schedules: ScheduleInfo[];
  /** The schedule whose runs the list below is showing, if it is showing one's. */
  selected: ScheduleRef | null;
  /** Called with a schedule to show only its runs, and with null to show all runs again. */
  onSelect: (schedule: ScheduleRef | null) => void;
}) {
  const pause = usePauseSchedule();
  const resume = useResumeSchedule();
  const busy = pause.isPending || resume.isPending;

  return (
    <Panel className="mt-5 overflow-x-auto p-0">
      <h2 className="px-3.5 pt-3 pb-1 font-semibold">Schedules</h2>
      <table className="w-full whitespace-nowrap">
        <thead className="text-xs/normal text-muted [&_th]:font-medium">
          <tr>
            <th className={CELL_CLASSES}>Workflow</th>
            <th className={CELL_CLASSES}>Schedule</th>
            <th className={CELL_CLASSES}>
              Cron <span className="font-normal">(UTC)</span>
            </th>
            <th className={CELL_CLASSES}>Next run</th>
            <th className={CELL_CLASSES}>Last run</th>
            <th className={CELL_CLASSES}></th>
          </tr>
        </thead>
        <tbody>
          {schedules.map((schedule) => {
            // Names this schedule, for the calls that change it or show its runs.
            const thisSchedule = { workflow: schedule.workflow, name: schedule.name };
            // A one-time schedule that has fired has no next run and nothing to pause.
            const done = schedule.cron === null && schedule.next_fire_at === null;
            const key = `${schedule.workflow}/${schedule.name}`;
            // A paused schedule isn't tried, so an error from before it was paused is old news.
            const failing = schedule.last_error !== null && !schedule.paused_at;
            const isSelected =
              selected?.workflow === schedule.workflow && selected.name === schedule.name;
            return (
              <Fragment key={key}>
                <tr className={failing ? "*:border-b-0" : "last:*:border-b-0"}>
                  <td className={CELL_CLASSES}>{schedule.workflow_title}</td>
                  <td className={CELL_CLASSES}>
                    <button
                      type="button"
                      className={`cursor-pointer text-blue hover:underline ${isSelected ? "font-semibold" : ""}`}
                      aria-pressed={isSelected}
                      title={
                        isSelected ? "Show all runs" : "Show only the runs this schedule started"
                      }
                      onClick={() => onSelect(isSelected ? null : thisSchedule)}
                    >
                      {schedule.name}
                    </button>
                  </td>
                  <td className={`${CELL_CLASSES} font-mono text-[13px]`}>
                    {schedule.cron ?? <span className="font-sans text-muted">once</span>}
                  </td>
                  <td className={CELL_CLASSES}>
                    {schedule.paused_at ? (
                      <Pill tone="amber">Paused</Pill>
                    ) : failing ? (
                      <Pill tone="red">Can't start</Pill>
                    ) : done ? (
                      <span className="text-muted">done</span>
                    ) : (
                      <Until at={schedule.next_fire_at} />
                    )}
                  </td>
                  <td className={CELL_CLASSES}>
                    <Age at={schedule.last_fired_at} />
                  </td>
                  <td className={`${CELL_CLASSES} text-right`}>
                    {schedule.paused_at ? (
                      <Button disabled={busy} onClick={() => resume.mutate(thisSchedule)}>
                        Resume
                      </Button>
                    ) : (
                      !done && (
                        <Button disabled={busy} onClick={() => pause.mutate(thisSchedule)}>
                          Pause
                        </Button>
                      )
                    )}
                  </td>
                </tr>
                {failing && (
                  <tr className="last:*:border-b-0">
                    <td colSpan={6} className={`${CELL_CLASSES} pt-0 whitespace-normal text-red`}>
                      Its last try at starting a run failed, and it is tried again every round:{" "}
                      {schedule.last_error}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {pause.error && (
        <ErrorMessage>Could not pause the schedule: {pause.error.message}</ErrorMessage>
      )}
      {resume.error && (
        <ErrorMessage>Could not resume the schedule: {resume.error.message}</ErrorMessage>
      )}
    </Panel>
  );
}
