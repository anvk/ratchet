import { useMutation, useQueryClient } from "@tanstack/react-query";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/** Stops a run that hasn't finished. */
export function useCancelRun({ id }: { id: string }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.runs.cancel(id),
    // Shows the run as cancelled at once, without waiting for the next poll.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEYS.runs.details({ id }) }),
  });
}
