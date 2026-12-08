import { advanceAll, advanceFor, defaults, store } from "./harness.ts";

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql } from "kysely";
import { defineWorkflow } from "../src/index.ts";
import { db } from "../src/stores/postgres/index.ts";

/** The engine's table names, taken by tables of the application's own. */
const TAKEN = [
  "workflows",
  "schedules",
  "workflow_runs",
  "step_runs",
  "signals",
  "events",
  "outbox",
];

before(async () => {
  for (const name of TAKEN) {
    await sql`CREATE TABLE public.${sql.ref(name)} (note text)`.execute(db);
  }
});
after(async () => {
  for (const name of TAKEN) {
    await sql`DROP TABLE public.${sql.ref(name)}`.execute(db);
  }
});

test("a run goes start to finish beside other tables with the engine's table names, and leaves them alone", async () => {
  const beside = defineWorkflow({
    name: "beside",
    version: "1",
    run: (ctx) => ctx.step("only", () => "done"),
  });
  const runId = await store.startRun({ definition: beside });
  await advanceAll([beside]);
  const claim = await store.claimStep({
    workerId: "test",
    workflows: [beside],
    order: "fair",
    defaults,
  });
  assert.ok(claim);
  await store.completeStep({
    claim,
    output: "done",
    claimNext: false,
    defaults,
    advance: advanceFor([beside]),
  });

  const run = await store.getRun({ runId });
  assert.equal(run?.status, "succeeded");
  for (const name of TAKEN) {
    const { rows } = await sql`SELECT 1 FROM public.${sql.ref(name)}`.execute(db);
    assert.equal(rows.length, 0, `public.${name} was written to`);
  }
});
