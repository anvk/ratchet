// Plain functions, so these need no database or workers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ENGINE_SETTINGS } from "../src/workflowEngine.constants.ts";
import {
  assertUnique,
  canCancel,
  canRedrive,
  retryDelayMs,
  stepDefaults,
} from "../src/workflowEngine.utils.ts";

test("assertUnique accepts names that are all different", () => {
  assert.doesNotThrow(() => assertUnique(["a", "b", "c"], "workflow"));
  assert.doesNotThrow(() => assertUnique([], "workflow"));
});

test("assertUnique names the duplicate and what it is", () => {
  assert.throws(() => assertUnique(["a", "b", "a"], "workflow"), /Duplicate workflow: a/);
});

test("retryDelayMs doubles from backoffMs on each attempt", () => {
  const delay = (attempt: number) =>
    retryDelayMs({ attempt, backoffMs: 1000, maxBackoffMs: 60_000, random: () => 0.5 });
  assert.deepEqual([1, 2, 3, 4].map(delay), [1000, 2000, 4000, 8000]);
});

test("retryDelayMs never goes past maxBackoffMs, before jitter", () => {
  assert.equal(
    retryDelayMs({ attempt: 20, backoffMs: 1000, maxBackoffMs: 30_000, random: () => 0.5 }),
    30_000,
  );
});

test("retryDelayMs spreads delays by up to 20% either way", () => {
  const delay = (random: number) =>
    retryDelayMs({ attempt: 1, backoffMs: 1000, maxBackoffMs: 30_000, random: () => random });
  assert.equal(delay(0), 800);
  assert.equal(delay(0.999_999), 1200);
});

test("stepDefaults picks the step-related settings", () => {
  assert.deepEqual(stepDefaults({ ...DEFAULT_ENGINE_SETTINGS, timeoutMs: 60_000 }), {
    leaseMs: 30_000,
    maxAttempts: 3,
    backoffMs: 1000,
    maxBackoffMs: 30_000,
    timeoutMs: 60_000,
  });
});

test("canRedrive allows cancelled runs and failures that a fix could cure, not decisions or runs still going", () => {
  assert.equal(canRedrive("cancelled", null), true);
  assert.equal(canRedrive("failed", "attempts_exhausted"), true);
  assert.equal(canRedrive("failed", "lost_worker"), true);
  assert.equal(canRedrive("failed", "unknown_step"), true);
  assert.equal(canRedrive("failed", "workflow_error"), true);
  assert.equal(canRedrive("failed", "nondeterministic"), true);
  assert.equal(canRedrive("failed", "non_retryable"), false);
  assert.equal(canRedrive("succeeded", null), false);
  assert.equal(canRedrive("running", null), false);
  assert.equal(canRedrive("queued", null), false);
});

test("canCancel allows any run that hasn't finished", () => {
  assert.equal(canCancel("queued"), true);
  assert.equal(canCancel("running"), true);
  assert.equal(canCancel("succeeded"), false);
  assert.equal(canCancel("failed"), false);
  assert.equal(canCancel("cancelled"), false);
});
