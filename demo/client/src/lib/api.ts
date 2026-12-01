/** Thrown when an API answers with an error status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RequestOptions {
  /** Defaults to GET. */
  method?: string;
  headers?: Record<string, string>;
  /** Sent as JSON when given. */
  body?: unknown;
}

/**
 * Calls a JSON API with fetch and returns the parsed response. Throws an
 * ApiError on 4xx/5xx, with the `error` text of the response if it has one,
 * else the status.
 *
 * A GET, which is the default:
 *
 *   const runs = await request<RunsResponse>("/api/runs");
 *
 * A POST. The body is turned into JSON and the content-type header is added for you:
 *
 *   const created = await request<StartRunResponse>("/api/runs", {
 *     method: "POST",
 *     body: { workflow: "payment" },
 *   });
 */
export async function request<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", headers = {}, body } = options;
  const hasBody = body !== undefined;

  const response = await fetch(url, {
    method,
    headers: hasBody ? { "content-type": "application/json", ...headers } : headers,
    body: hasBody ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const errorBody = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(
      response.status,
      errorBody?.error ?? `${response.status} ${response.statusText}`,
    );
  }
  return response.json() as Promise<T>;
}
