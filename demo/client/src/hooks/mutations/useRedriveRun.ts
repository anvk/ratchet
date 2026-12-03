import { useMutation, useQueryClient } from "@tanstack/react-query";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/** Resumes a failed or cancelled run from the steps that didn't succeed. */
export function useRedriveRun({ id }: { id: string }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.runs.redrive(id),
    // The run is running again, so start polling it and its history.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEYS.runs.details({ id }) }),
  });
}
