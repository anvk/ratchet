// Stub payment operations. No real money or payment provider is involved.
//
// This file knows nothing about the workflow engine. The functions could be
// called from anywhere, and a real integration would replace their insides.

import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

/**
 * A decision against the payment, such as insufficient funds. Trying again
 * would give the same answer, unlike a timeout, which might pass.
 */
export class PaymentDeclined extends Error {
  override name = "PaymentDeclined";
}

export type Outcome = "clear" | "insufficient-funds" | "risk-declined" | "sanctions-match";

/** Stands in for the outside world: how slow it is, and what it decides. */
export interface Simulation {
  /** Force a result instead of leaving it to chance. */
  forceOutcome?: Outcome;
  /** Multiplies waits and simulation size. 0 runs instantly. */
  timeScale: number;
  /** A random-looking number in [min, max) that always repeats for the same label. */
  random(range: { label: string; min: number; max: number }): number;
}

// The ledger has its own connection. allowExitOnIdle lets a stopping worker
// exit without closing it.
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, allowExitOnIdle: true });

pool.on("error", (err) => console.error("idle ledger connection error:", err.message));

/**
 * Builds a Simulation whose numbers depend only on `key` and each label. Put
 * the attempt in the key so a call that fails once won't fail on every retry.
 */
export function createSimulation({
  key,
  forceOutcome,
  timeScale = 1,
}: {
  key: string;
  forceOutcome?: Outcome;
  timeScale?: number;
}): Simulation {
  return {
    forceOutcome,
    timeScale,
    random({ label, min, max }) {
      const digest = createHash("sha256").update(`${key}:${label}`).digest();
      return min + (digest.readUInt32BE(0) / 2 ** 32) * (max - min);
    },
  };
}

/** Waits for a random time in the range, like a slow network call. */
function pause({
  simulation,
  minMs,
  maxMs,
}: {
  simulation: Simulation;
  minMs: number;
  maxMs: number;
}) {
  return sleep(
    simulation.random({ label: "pause", min: minMs, max: maxMs }) * simulation.timeScale,
  );
}

/**
 * mulberry32: a tiny, fast, seedable random number generator. Returns a
 * function that gives the next whole number in [0, 2 ** 32) each time it is
 * called, always the same series for the same seed.
 */
function randomNumbers(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return (mixed ^ (mixed >>> 14)) >>> 0;
  };
}

/**
 * Monte Carlo risk score: the percentage of simulated random walks that
 * breach a limit. Deliberately CPU-heavy and synchronous, so it blocks the
 * event loop while it runs.
 */
function simulateRisk({
  paths,
  limitInSigmas,
  seed,
}: {
  paths: number;
  limitInSigmas: number;
  seed: number;
}): number {
  const stepsPerPath = 250;
  const limit = limitInSigmas * Math.sqrt(stepsPerPath);
  const next = randomNumbers(seed);
  let breaches = 0;

  for (let path = 0; path < paths; path++) {
    // A walk that steps up or down by one, and how far from the start it ever got.
    let position = 0;
    let peak = 0;
    for (let step = 0; step < stepsPerPath; step++) {
      position += next() % 2 === 0 ? 1 : -1;
      if (Math.abs(position) > peak) peak = Math.abs(position);
    }
    if (peak >= limit) breaches++;
  }
  return Math.round((breaches / paths) * 100);
}

/** Accepts a payment request and fixes its amount and accounts. */
export async function receivePayment({
  paymentId,
  amountCents,
  from,
  simulation,
}: {
  paymentId: string;
  amountCents?: number;
  /** The sender's account. A default one if not given. */
  from?: string;
  simulation: Simulation;
}) {
  await pause({ simulation, minMs: 500, maxMs: 1000 });
  return {
    paymentId,
    amountCents:
      amountCents ?? Math.round(simulation.random({ label: "amount", min: 1_000, max: 250_000 })),
    from: from ?? "acct_sender",
    to: "acct_merchant",
  };
}

/** Checks that the sender can cover the amount, and throws if not. */
export async function validateAccount({
  amountCents,
  simulation,
}: {
  amountCents: number;
  simulation: Simulation;
}) {
  await pause({ simulation, minMs: 1000, maxMs: 3000 });
  const balanceCents = Math.round(
    simulation.random({ label: "balance", min: 100_000, max: 1_000_000 }),
  );
  const forced = simulation.forceOutcome;
  const insufficient = forced ? forced === "insufficient-funds" : amountCents > balanceCents;
  if (insufficient) throw new PaymentDeclined("Insufficient funds");
  return { balanceCents };
}

/**
 * Scores the payment's risk, and throws if the score is above 85. 1 to 2
 * million paths take about 3 to 4.5 seconds of blocked event loop on an Apple
 * Silicon laptop. `overloaded` runs a fixed 8 million (about 18 seconds), like
 * an unusually heavy calculation.
 */
export async function scoreRisk({
  simulation,
  overloaded = false,
}: {
  simulation: Simulation;
  overloaded?: boolean;
}) {
  await pause({ simulation, minMs: 200, maxMs: 500 });
  const forced = simulation.forceOutcome;
  // A limit almost every walk breaches, one almost none does, or one left to chance.
  let limitInSigmas: number;
  if (forced === "risk-declined") limitInSigmas = 0.05;
  else if (forced) limitInSigmas = 2.5;
  else limitInSigmas = simulation.random({ label: "risk-limit", min: 0, max: 2 });

  let paths: number;
  if (simulation.timeScale === 0) paths = 200;
  else if (overloaded) paths = 8_000_000;
  else paths = Math.round(simulation.random({ label: "paths", min: 1_000_000, max: 2_000_000 }));
  const score = simulateRisk({
    paths,
    limitInSigmas,
    seed: Math.floor(simulation.random({ label: "simulation", min: 0, max: 2 ** 32 })),
  });
  if (score > 85) throw new PaymentDeclined(`Risk score ${score}: declined`);
  return { score };
}

/**
 * Checks both parties against a fake sanctions list, and throws on a match.
 * The fake vendor is flaky: without a forced outcome, 15% of calls time out,
 * which is worth retrying. `timesOut` makes the vendor answer with a timeout
 * error. `hangs` makes it never answer, until the caller's `signal` fires.
 */
export async function screenSanctions({
  simulation,
  timesOut = false,
  hangs = false,
  signal,
}: {
  simulation: Simulation;
  timesOut?: boolean;
  hangs?: boolean;
  /** Fires when the caller has stopped waiting for an answer. */
  signal?: AbortSignal;
}) {
  await pause({ simulation, minMs: 1000, maxMs: 4000 });
  // 2 ** 31 - 1 ms is the longest delay a timer accepts. Aborting rejects it.
  if (hangs) await sleep(2 ** 31 - 1, undefined, { signal });
  const forced = simulation.forceOutcome;
  const flaky = !forced && simulation.random({ label: "vendor", min: 0, max: 1 }) < 0.15;
  if (timesOut || flaky) throw new Error("Sanctions vendor timed out");
  const match = forced
    ? forced === "sanctions-match"
    : simulation.random({ label: "sanctions", min: 0, max: 1 }) < 0.1;
  if (match) throw new PaymentDeclined("Sanctions list match");
  return { result: "clear" };
}

/**
 * Writes matching debit and credit entries. One statement, so they are atomic.
 * Safe to repeat: posting a payment that's already posted changes nothing, so a
 * retry can't charge twice.
 *
 * `responseTimesOut` makes the write succeed but then throw, like a ledger
 * service whose reply never arrives: the caller can't tell it worked.
 */
export async function postLedger({
  paymentId,
  from,
  to,
  amountCents,
  simulation,
  responseTimesOut = false,
}: {
  paymentId: string;
  from: string;
  to: string;
  amountCents: number;
  simulation: Simulation;
  responseTimesOut?: boolean;
}) {
  await pause({ simulation, minMs: 500, maxMs: 1000 });
  await pool.query(
    `INSERT INTO public.ledger_entries (payment_id, account, direction, amount_cents)
     VALUES ($1, $2, 'debit', $4), ($1, $3, 'credit', $4)
     ON CONFLICT (payment_id, direction) DO NOTHING`,
    [paymentId, from, to, amountCents],
  );
  if (responseTimesOut) throw new Error("Ledger response timed out");
  return { posted: true };
}
