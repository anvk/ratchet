import type { ScheduleRef } from "@ratchet/api/types";
import type { WorkflowRunStatus } from "@ratchet/engine/constants";
import { assembleUrl } from "./utils/url";

/**
 * Every page in the dashboard, as functions that build its URL. Links,
 * navigate() calls and the routes in main.tsx all use these, so a path is
 * only written once.
 */
export const URLS = {
  runs: {
    /** The runs list, optionally filtered to one status, to the runs one schedule started, or both. */
    list: (params?: { status?: WorkflowRunStatus; schedule?: ScheduleRef }) =>
      assembleUrl("/", {
        status: params?.status,
        workflow: params?.schedule?.workflow,
        schedule: params?.schedule?.name,
      }),
    /**
     * One run's page. Called with `{ id: ":id" }`, it gives the route pattern,
     * which is how main.tsx defines the route.
     */
    details: (params: { id: string }) => assembleUrl(`/runs/${params.id}`, {}),
  },
};
