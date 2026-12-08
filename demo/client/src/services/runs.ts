import type { EventsResponse, RunDetail, RunsResponse, StartRunResponse } from "@ratchet/api/types";
import type { WorkflowRunStatus } from "@ratchet/engine/constants";
import type { ApiClient } from "./client";

/** The run endpoints. Reached through a client: `api.runs.list()`. */
export class Runs {
  constructor(private readonly client: ApiClient) {}

  /**
   * GET /runs: one page of runs, newest first, with how many runs there are of
   * each status. `status` narrows it to one status, and `workflow` with
   * `schedule` to the runs that schedule started. Pass a page's `next_cursor`
   * as `cursor` to get the next page.
   */
  list(
    params: {
      status?: WorkflowRunStatus;
      workflow?: string;
      schedule?: string;
      cursor?: string;
    } = {},
  ) {
    return this.client.get<RunsResponse>("/runs", params);
  }

  /** GET /runs/{id}: a run and its steps. */
  get(id: string) {
    return this.client.get<RunDetail>(`/runs/${id}`);
  }

  /** GET /runs/{id}/events: a run's history, oldest first. */
  async events(id: string) {
    const { events } = await this.client.get<EventsResponse>(`/runs/${id}/events`);
    return events;
  }

  /** POST /runs/{id}/redrive: resumes a failed or cancelled run from the steps that didn't succeed. */
  redrive(id: string) {
    return this.client.post<StartRunResponse>(`/runs/${id}/redrive`, {});
  }

  /** POST /runs/{id}/cancel: stops a run that hasn't finished. */
  cancel(id: string) {
    return this.client.post<StartRunResponse>(`/runs/${id}/cancel`, {});
  }

  /** POST /runs/{id}/signals: sends a signal to a run that hasn't finished. */
  signal(id: string, { name, payload }: { name: string; payload?: unknown }) {
    return this.client.post<StartRunResponse>(`/runs/${id}/signals`, { name, payload });
  }

  /** POST /runs: starts a run of a workflow and returns its id. */
  start({ workflow, input }: { workflow: string; input: object }) {
    return this.client.post<StartRunResponse>("/runs", { workflow, input });
  }
}
