import type { ScheduleRef, SchedulesResponse } from "@ratchet/api/types";
import type { ApiClient } from "./client";

/** The schedule endpoints. Reached through a client: `api.schedules.list()`. */
export class Schedules {
  constructor(private readonly client: ApiClient) {}

  /** GET /schedules: every schedule, with when it next fires. */
  async list() {
    const { schedules } = await this.client.get<SchedulesResponse>("/schedules");
    return schedules;
  }

  /** POST /schedules/{workflow}/{name}/pause: stops a schedule from firing. */
  pause({ workflow, name }: ScheduleRef) {
    return this.client.post<ScheduleRef>(`${this.path({ workflow, name })}/pause`, {});
  }

  /** POST /schedules/{workflow}/{name}/resume: lets a paused schedule fire again. */
  resume({ workflow, name }: ScheduleRef) {
    return this.client.post<ScheduleRef>(`${this.path({ workflow, name })}/resume`, {});
  }

  /** The path of one schedule. Names are free text, so they are encoded. */
  private path({ workflow, name }: ScheduleRef) {
    return `/schedules/${encodeURIComponent(workflow)}/${encodeURIComponent(name)}`;
  }
}
