// Runs against a local stand-in server, so no API or database is needed.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { ApiError } from "../src/lib/api.ts";
import { ApiClient } from "../src/services/client.ts";

/** Every request the stand-in server received, in order. */
const received: { method: string; url: string; contentType?: string; body: string }[] = [];

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const url = req.url ?? "";
    received.push({
      method: req.method ?? "",
      url,
      contentType: req.headers["content-type"],
      body,
    });
    res.setHeader("content-type", "application/json");
    if (url.startsWith("/runs/missing")) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Run not found" }));
    } else if (url.startsWith("/runs/broken")) {
      res.statusCode = 500;
      res.end("not json");
    } else if (url.endsWith("/events")) {
      res.end(JSON.stringify({ events: [{ id: "1", type: "run_queued" }] }));
    } else if (url === "/workflows") {
      res.end(JSON.stringify({ workflows: [{ name: "payment" }] }));
    } else if (req.method === "POST") {
      res.statusCode = 201;
      res.end(JSON.stringify({ id: "run-1" }));
    } else {
      res.end(JSON.stringify({ runs: [], next_cursor: null, counts: {} }));
    }
  });
});

let api: ApiClient;
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  api = new ApiClient({ baseUrl: `http://127.0.0.1:${port}` });
});
after(() => server.close());

/** The last request the server received. */
const last = () => received.at(-1)!;

test("runs.list sends only the parameters that have a value", async () => {
  await api.runs.list();
  assert.equal(last().url, "/runs");

  await api.runs.list({ status: "failed", cursor: undefined });
  assert.equal(last().url, "/runs?status=failed");

  await api.runs.list({ status: undefined, cursor: "2026-11-10T12:00:00.000000Z|abc" });
  assert.equal(
    new URL(last().url, "http://stand-in").searchParams.get("cursor"),
    "2026-11-10T12:00:00.000000Z|abc",
  );
});

test("runs.get asks for one run, with no body", async () => {
  await api.runs.get("run-1");
  assert.deepEqual(last(), { method: "GET", url: "/runs/run-1", contentType: undefined, body: "" });
});

test("runs.events and workflows.list hand back the list itself", async () => {
  assert.deepEqual(await api.runs.events("run-1"), [{ id: "1", type: "run_queued" }]);
  assert.equal(last().url, "/runs/run-1/events");

  assert.deepEqual(await api.workflows.list(), [{ name: "payment" }]);
  assert.equal(last().url, "/workflows");
});

test("runs.start posts the workflow and input as JSON", async () => {
  const started = await api.runs.start({ workflow: "payment", input: { amountCents: 500 } });

  assert.deepEqual(started, { id: "run-1" });
  assert.deepEqual(last(), {
    method: "POST",
    url: "/runs",
    contentType: "application/json",
    body: JSON.stringify({ workflow: "payment", input: { amountCents: 500 } }),
  });
});

test("an error status throws an ApiError with the API's own message", async () => {
  await assert.rejects(
    api.runs.get("missing"),
    (err) => err instanceof ApiError && err.status === 404 && err.message === "Run not found",
  );
});

test("an error with no message in its body throws an ApiError with the status", async () => {
  await assert.rejects(
    api.runs.get("broken"),
    (err) =>
      err instanceof ApiError && err.status === 500 && err.message === "500 Internal Server Error",
  );
});
