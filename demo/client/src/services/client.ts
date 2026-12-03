import { request } from "../lib/api";
import { Runs } from "./runs";
import { Schedules } from "./schedules";
import { Workflows } from "./workflows";

/** Query string values. Entries that are `undefined` are left out. */
export type Params = Record<string, string | number | boolean | undefined>;

/**
 * Calls the demo's HTTP API:
 *
 *   const api = new ApiClient({ baseUrl: "http://localhost:4000" });
 *   const { runs } = await api.runs.list({ status: "failed" });
 *   const workflows = await api.workflows.list();
 *
 * This class knows how to call the API: the base URL and how a query string is
 * built. The endpoints themselves are grouped by resource, like `runs`.
 */
export class ApiClient {
  readonly runs = new Runs(this);
  readonly schedules = new Schedules(this);
  readonly workflows = new Workflows(this);

  private readonly baseUrl: string;

  /** `baseUrl` is a full URL, like "http://localhost:4000", with no slash at the end. */
  constructor({ baseUrl }: { baseUrl: string }) {
    this.baseUrl = baseUrl;
  }

  /** The full URL for a path, with the params that have a value as the query string. */
  private buildUrl(path: string, params: Params = {}): string {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /** GETs a path, like "/runs". */
  get<T>(path: string, params: Params = {}): Promise<T> {
    return request<T>(this.buildUrl(path, params));
  }

  /** POSTs `body` as JSON to a path, like "/runs". */
  post<T>(path: string, body: unknown): Promise<T> {
    return request<T>(this.buildUrl(path), { method: "POST", body });
  }
}
