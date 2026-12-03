import { useQuery } from "@tanstack/react-query";
import { REFETCH_INTERVAL_MS } from "../../constants/polling";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/** Every schedule with when it next fires, refreshed on an interval. */
export function useSchedules() {
  return useQuery({
    queryKey: QUERY_KEYS.schedules.list(),
    queryFn: () => api.schedules.list(),
    refetchInterval: REFETCH_INTERVAL_MS.schedules,
  });
}
