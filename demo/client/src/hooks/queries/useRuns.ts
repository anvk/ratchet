import { useQuery } from "@tanstack/react-query";
import type { ScheduleRef } from "@ratchet/api/types";
import type { WorkflowRunStatus } from "@ratchet/engine/constants";
import { REFETCH_INTERVAL_MS } from "../../constants/polling";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/**
 * One page of the runs list with counts per status, refreshed on an interval.
 * With `schedule`, both are of the runs that schedule started.
 */
export function useRuns({
  status,
  schedule,
  cursor,
}: {
  status: WorkflowRunStatus | "all";
  schedule: ScheduleRef | null;
  cursor: string | null;
}) {
  return useQuery({
    queryKey: QUERY_KEYS.runs.list({ status, schedule, cursor }),
    queryFn: () =>
      api.runs.list({
        status: status === "all" ? undefined : status,
        workflow: schedule?.workflow,
        schedule: schedule?.name,
        cursor: cursor ?? undefined,
      }),
    refetchInterval: REFETCH_INTERVAL_MS.runs,
  });
}
