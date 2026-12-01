import assert from "node:assert/strict";
import { test } from "node:test";
import { assertUnique } from "../src/workflowEngine.utils.ts";

test("assertUnique accepts names that are all different", () => {
  assert.doesNotThrow(() => assertUnique(["a", "b", "c"], "workflow"));
  assert.doesNotThrow(() => assertUnique([], "workflow"));
});

test("assertUnique names the duplicate and what it is", () => {
  assert.throws(() => assertUnique(["a", "b", "a"], "workflow"), /Duplicate workflow: a/);
});
