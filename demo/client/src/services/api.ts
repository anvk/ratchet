import { ApiClient } from "./client";

/** The client the dashboard uses. Vite proxies /api on the page's own address to the API server. */
export const api = new ApiClient({ baseUrl: `${window.location.origin}/api` });
