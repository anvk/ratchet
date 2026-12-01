import { useQuery } from "@tanstack/react-query";
import type { WorkflowRunStatus } from "@ratchet/engine/constants";
import { REFETCH_INTERVAL_MS } from "../../constants/polling";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/** One page of the runs list with counts per status, refreshed on an interval. */
export function useRuns({
  status,
  cursor,
}: {
  status: WorkflowRunStatus | "all";
  cursor: string | null;
}) {
  return useQuery({
    queryKey: QUERY_KEYS.runs.list({ status, cursor }),
    queryFn: () =>
      api.runs.list({
        status: status === "all" ? undefined : status,
        cursor: cursor ?? undefined,
      }),
    refetchInterval: REFETCH_INTERVAL_MS.runs,
  });
}
