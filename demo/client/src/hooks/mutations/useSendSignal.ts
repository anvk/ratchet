import { useMutation, useQueryClient } from "@tanstack/react-query";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/** Sends a signal to a run, for its wait of that name. */
export function useSendSignal({ id }: { id: string }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (signal: { name: string; payload?: unknown }) => api.runs.signal(id, signal),
    // Shows what the signal changed at once, without waiting for the next poll.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEYS.runs.details({ id }) }),
  });
}
