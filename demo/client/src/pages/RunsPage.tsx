import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import type { ScheduleRef } from "@ratchet/api/types";
import { WORKFLOW_RUN_STATUSES, type WorkflowRunStatus } from "@ratchet/engine/constants";
import { useRuns } from "../hooks/queries/useRuns";
import { useSchedules } from "../hooks/queries/useSchedules";
import { Age } from "../components/Age";
import { Elapsed } from "../components/Elapsed";
import { StatusBadge } from "../components/StatusBadge";
import { FAILURE_REASON_LABELS, RUN_STATUS_LABELS } from "../constants/statuses";
import { CELL_CLASSES } from "../constants/table";
import { URLS } from "../urls";
import { formatDuration, formatUtcMinute } from "../utils/format";
import { Button } from "../components/Button";
import { ErrorMessage } from "../components/ErrorMessage";
import { SchedulesPanel } from "../components/SchedulesPanel";
import { StartRunForm } from "../components/StartRunForm";

const TABS = WORKFLOW_RUN_STATUSES;

export function RunsPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const requestedStatus = params.get("status") as WorkflowRunStatus | null;
  const tab: WorkflowRunStatus | "all" =
    requestedStatus && TABS.includes(requestedStatus) ? requestedStatus : "all";
  // Together they name a schedule, and the list is then of the runs it started.
  const scheduleWorkflow = params.get("workflow");
  const scheduleName = params.get("schedule");
  const schedule: ScheduleRef | null =
    scheduleWorkflow && scheduleName ? { workflow: scheduleWorkflow, name: scheduleName } : null;
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1) ?? null;

  const { data, error } = useRuns({ status: tab, schedule, cursor });
  const { data: schedules } = useSchedules();

  /** Goes to the first page of a status's runs, of `of`'s runs if it names a schedule. */
  function showRuns({ status, of }: { status: WorkflowRunStatus | "all"; of: ScheduleRef | null }) {
    setCursors([]);
    navigate(
      URLS.runs.list({ status: status === "all" ? undefined : status, schedule: of ?? undefined }),
    );
  }

  const selectTab = (next: WorkflowRunStatus | "all") => showRuns({ status: next, of: schedule });

  /** One run opens its page. Several stay on the list, so they can be watched together. */
  function onStarted(runs: { id: string }[]) {
    if (runs.length === 1) navigate(URLS.runs.details({ id: runs[0].id }));
    else showRuns({ status: "all", of: null });
  }

  const totalRuns = data ? Object.values(data.counts).reduce((sum, count) => sum + count, 0) : 0;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold">Workflow runs</h1>
        <StartRunForm onStarted={onStarted} />
      </div>

      {schedules && schedules.length > 0 && (
        <SchedulesPanel
          schedules={schedules}
          selected={schedule}
          onSelect={(of) => showRuns({ status: "all", of })}
        />
      )}

      {schedule && (
        <p className="mt-5 -mb-2 text-muted">
          Runs started by the schedule <span className="font-medium text-ink">{schedule.name}</span>
          . <Button onClick={() => showRuns({ status: tab, of: null })}>Show all runs</Button>
        </p>
      )}

      <div className="mt-5 mb-3 flex gap-1 overflow-x-auto" role="tablist">
        <Button
          variant="tab"
          role="tab"
          aria-selected={tab === "all"}
          onClick={() => selectTab("all")}
        >
          All <Count>{totalRuns}</Count>
        </Button>
        {TABS.map((status) => (
          <Button
            key={status}
            variant="tab"
            role="tab"
            aria-selected={tab === status}
            onClick={() => selectTab(status)}
          >
            {RUN_STATUS_LABELS[status]} <Count>{data?.counts[status] ?? 0}</Count>
          </Button>
        ))}
      </div>

      {error && <ErrorMessage>Could not reach the API: {error.message}</ErrorMessage>}

      <div className="overflow-x-auto rounded-lg border border-line bg-surface">
        <table className="w-full whitespace-nowrap">
          <thead className="text-xs/normal text-muted [&_th]:font-medium">
            <tr>
              <th className={CELL_CLASSES}>Run</th>
              {schedule ? (
                <>
                  <th className={CELL_CLASSES}>
                    Due <span className="font-normal">(UTC)</span>
                  </th>
                  <th className={CELL_CLASSES}>Started after</th>
                </>
              ) : (
                <th className={CELL_CLASSES}>Workflow</th>
              )}
              <th className={CELL_CLASSES}>Status</th>
              <th className={CELL_CLASSES}>Progress</th>
              <th className={CELL_CLASSES}>Created</th>
              <th className={CELL_CLASSES}>Duration</th>
            </tr>
          </thead>
          <tbody>
            {data?.runs.map((run) => (
              <tr
                key={run.id}
                className="cursor-pointer hover:bg-grey-soft last:*:border-b-0"
                onClick={() => navigate(URLS.runs.details({ id: run.id }))}
              >
                <td className={CELL_CLASSES}>
                  <Link
                    className="font-mono text-[13px]"
                    to={URLS.runs.details({ id: run.id })}
                    onClick={(event) => event.stopPropagation()}
                  >
                    {run.id.slice(0, 8)}
                  </Link>
                </td>
                {schedule ? (
                  <>
                    <td className={`${CELL_CLASSES} font-mono text-[13px]`}>
                      {formatUtcMinute(run.scheduled_for)}
                    </td>
                    {/* How long after its tick the run was created: `now` is unused for an interval that has ended. */}
                    <td className={`${CELL_CLASSES} font-mono text-[13px]`}>
                      {formatDuration({ start: run.scheduled_for, end: run.created_at, now: 0 })}
                    </td>
                  </>
                ) : (
                  <td className={CELL_CLASSES}>{run.workflow_title}</td>
                )}
                <td className={CELL_CLASSES}>
                  <StatusBadge status={run.status} />
                  {run.failure_reason && (
                    <span className="ml-2 text-xs text-muted">
                      {FAILURE_REASON_LABELS[run.failure_reason]}
                    </span>
                  )}
                </td>
                <td className={`${CELL_CLASSES} font-mono text-[13px]`}>
                  {run.steps_done}/{run.steps_total}
                </td>
                <td className={CELL_CLASSES}>
                  <Age at={run.created_at} />
                </td>
                <td className={`${CELL_CLASSES} font-mono text-[13px]`}>
                  <Elapsed start={run.started_at} end={run.finished_at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data?.runs.length === 0 && (
          <p className="p-8 text-center text-muted">
            {schedule
              ? "This schedule has started no runs here."
              : "No runs here yet. Choose a workflow and press Start run."}
          </p>
        )}
      </div>

      {(cursors.length > 0 || data?.next_cursor) && (
        <div className="mt-3 flex justify-end gap-2">
          <Button disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>
            Newer
          </Button>
          <Button
            disabled={!data?.next_cursor}
            onClick={() => data?.next_cursor && setCursors([...cursors, data.next_cursor])}
          >
            Older
          </Button>
        </div>
      )}
    </>
  );
}

/** The number next to each tab's label. */
function Count({ children }: { children: number }) {
  return <span className="ml-0.5 font-mono text-xs/normal text-muted">{children}</span>;
}
