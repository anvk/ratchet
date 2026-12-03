import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ScheduleRef } from "@ratchet/api/types";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/** Pauses a schedule: it skips its ticks until resumed. */
export function usePauseSchedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (schedule: ScheduleRef) => api.schedules.pause(schedule),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEYS.schedules.list() }),
  });
}
