import type { WorkflowsResponse } from "@ratchet/api/types";
import type { ApiClient } from "./client";

/** The workflow endpoints. Reached through a client: `api.workflows.list()`. */
export class Workflows {
  constructor(private readonly client: ApiClient) {}

  /** GET /workflows: the workflows that can be started, with their presets. */
  async list() {
    const { workflows } = await this.client.get<WorkflowsResponse>("/workflows");
    return workflows;
  }
}
