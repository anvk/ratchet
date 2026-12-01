import { useQuery } from "@tanstack/react-query";
import { QUERY_KEYS } from "../../queryKeys";
import { api } from "../../services/api";

/** Every workflow that can be started, with its presets. */
export function useWorkflows() {
  return useQuery({
    queryKey: QUERY_KEYS.workflows.list(),
    queryFn: () => api.workflows.list(),
  });
}
