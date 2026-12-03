import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ScheduleRef } from "@ratchet/api/types";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/** Resumes a paused schedule, from its next tick. */
export function useResumeSchedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (schedule: ScheduleRef) => api.schedules.resume(schedule),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEYS.schedules.list() }),
  });
}
