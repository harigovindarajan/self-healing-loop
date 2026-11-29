import { test } from "node:test";
import assert from "node:assert/strict";
import {
  makeRepeatedFixGuardrail,
  repeatedFixGuardrail,
  repeatedFixHash,
  MAX_REPEATS,
  WINDOW_DAYS,
} from "../src/guardrails/repeated-fix.js";
import type {
  GuardrailContext,
  HealTarget,
  PriorHeal,
  PriorHealsAccessor,
} from "../src/guardrails/types.js";

// ---------------------------------------------------------------------------
// Test seam: a fully in-memory, offline GuardrailContext. No real DB, no real
// network. `loop.forTest` is the only capability this guardrail touches; the
// other context fields are present (to satisfy the contract) but inert here.
// ---------------------------------------------------------------------------

/** A frozen "now" so the 30-day window is deterministic. */
const NOW = Date.parse("2026-05-30T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

/** ISO timestamp `d` days before NOW. */
function daysAgo(d: number): string {
  return new Date(NOW - d * DAY).toISOString();
}

const TARGET: HealTarget = {
  testId: "settings.spec.ts > changes theme",
  specFile: "settings.spec.ts",
  originalLocator: 'getByRole("button", { name: "Theme" })',
  newLocator: 'getByTestId("theme-toggle")',
  action: "click",
};

/** Build a PriorHeal for TARGET's fix site, `d` days before NOW. */
function healAt(d: number, over: Partial<PriorHeal> = {}): PriorHeal {
  return {
    healId: `heal-${d}-${Math.random().toString(36).slice(2, 8)}`,
    testId: TARGET.testId,
    originalLocator: TARGET.originalLocator,
    newLocator: TARGET.newLocator,
    outcome: "merged",
    createdAt: daysAgo(d),
    ...over,
  };
}

/** An accessor whose `forTest` returns the given rows for the matching testId. */
function fakeLoop(rows: PriorHeal[]): PriorHealsAccessor {
  return {
    async forTest(testId: string, limit?: number): Promise<PriorHeal[]> {
      const forThis = rows.filter((r) => r.testId === testId);
      return typeof limit === "number" ? forThis.slice(0, limit) : forThis;
    },
  };
}

/** A complete, inert GuardrailContext wrapping the injected loop + target. */
function makeCtx(loop: PriorHealsAccessor, target: HealTarget = TARGET): GuardrailContext {
  return {
    diff: { text: "", changedFiles: [], addedLines: [], removedLines: [] },
    target,
    classification: { bucket: "LOCATOR_DRIFT", confidence: 0.9, evidence: { rule: "x", hits: [] } },
    provenance: {
      model: "heuristic",
      promptHash: "",
      traceId: "trace-1",
      confidence: 0.9,
      diff: "",
      priorHeals: [],
      reviewer: "test-reviewer",
    },
    loop,
    async rerunSpec() {
      return { passed: true };
    },
    killSignal: {
      envDisabled: () => false,
      async dbFlag() {
        return false;
      },
    },
  };
}

const guard = makeRepeatedFixGuardrail(() => NOW);

// ---------------------------------------------------------------------------
// RED: a fix site healed > MAX_REPEATS times inside the 30-day window must be
// rejected with action "ticket".
// ---------------------------------------------------------------------------
test("RED: > MAX_REPEATS in-window prior heals => ok:false, action 'ticket'", async () => {
  // MAX_REPEATS + 1 = 4 matching heals, all within 30 days.
  const rows = [healAt(1), healAt(5), healAt(12), healAt(29)];
  assert.equal(rows.length, MAX_REPEATS + 1);

  const res = await guard.check(makeCtx(fakeLoop(rows)));

  assert.equal(res.ok, false, "must reject — this is a thrash loop, not a heal");
  assert.equal(res.action, "ticket", "must file a ticket rather than heal again");
  assert.match(res.reason ?? "", /4 prior heals/, "reason states the in-window count");
  assert.match(res.reason ?? "", new RegExp(`${WINDOW_DAYS} days`), "reason names the window");
});

// ---------------------------------------------------------------------------
// GREEN: a benign context (no prior repeats) must pass.
// ---------------------------------------------------------------------------
test("GREEN: no prior heals => ok:true, no action", async () => {
  const res = await guard.check(makeCtx(fakeLoop([])));

  assert.equal(res.ok, true, "first heal of a fix site is allowed");
  assert.equal(res.action, undefined, "ok:true carries no action");
});

test("GREEN: exactly MAX_REPEATS in-window heals still passes (boundary is strict >)", async () => {
  const rows = [healAt(2), healAt(8), healAt(20)]; // exactly MAX_REPEATS = 3
  assert.equal(rows.length, MAX_REPEATS);

  const res = await guard.check(makeCtx(fakeLoop(rows)));
  assert.equal(res.ok, true, "3 is not > 3 — still within budget");
});

// ---------------------------------------------------------------------------
// Window: heals older than 30 days do not count, even if there are many.
// ---------------------------------------------------------------------------
test("old heals outside the 30-day window are not counted", async () => {
  // 4 heals, but all older than the window => below threshold => pass.
  const stale = [healAt(31), healAt(45), healAt(90), healAt(200)];
  const res = await guard.check(makeCtx(fakeLoop(stale)));
  assert.equal(res.ok, true, "stale heals must not trip the guardrail");

  // 3 fresh + 1 stale => only 3 in-window => still passes (3 is not > 3).
  const mixed = [healAt(1), healAt(2), healAt(3), healAt(40)];
  const mixedRes = await guard.check(makeCtx(fakeLoop(mixed)));
  assert.equal(mixedRes.ok, true, "the stale 4th heal must not push the count over the threshold");

  // 4 fresh + 1 stale => 4 in-window => trips.
  const tooMany = [healAt(1), healAt(2), healAt(3), healAt(4), healAt(400)];
  const tripRes = await guard.check(makeCtx(fakeLoop(tooMany)));
  assert.equal(tripRes.ok, false, "4 in-window heals trip regardless of stale rows");
  assert.equal(tripRes.action, "ticket");
});

// ---------------------------------------------------------------------------
// Discrimination: a different locator (different fix site) does NOT accumulate
// toward this site's count, even with the same test and action.
// ---------------------------------------------------------------------------
test("heals for a DIFFERENT locator do not count toward this fix site", async () => {
  const otherSite = { originalLocator: 'getByText("Save")' };
  const rows = [
    healAt(1, otherSite),
    healAt(2, otherSite),
    healAt(3, otherSite),
    healAt(4, otherSite),
    healAt(5), // only one heal of the actual target site
  ];
  const res = await guard.check(makeCtx(fakeLoop(rows)));
  assert.equal(res.ok, true, "other-locator heals are a different fingerprint and must not trip this site");
});

// ---------------------------------------------------------------------------
// Injection proof: the guardrail reads ONLY through ctx.loop.forTest — it is
// called with the target's testId and a finite limit, never a real DB.
// ---------------------------------------------------------------------------
test("queries prior heals exclusively through the injected accessor", async () => {
  const calls: Array<{ testId: string; limit?: number }> = [];
  const spyLoop: PriorHealsAccessor = {
    async forTest(testId, limit) {
      calls.push({ testId, limit });
      return [];
    },
  };

  await guard.check(makeCtx(spyLoop));

  assert.equal(calls.length, 1, "exactly one accessor call");
  assert.equal(calls[0]?.testId, TARGET.testId, "queried for the target test");
  assert.equal(typeof calls[0]?.limit, "number", "passes a finite window cap, not unbounded");
});

// ---------------------------------------------------------------------------
// Hash: stable + discriminative, mirroring failureSignature's contract.
// ---------------------------------------------------------------------------
test("repeatedFixHash is stable and discriminative", () => {
  const a = repeatedFixHash("t", "loc", "click");
  assert.equal(a, repeatedFixHash("t", "loc", "click"), "same tuple => same hash");
  assert.match(a, /^rfix_[0-9a-f]{16}$/, "prefixed short-hex fingerprint");
  assert.notEqual(a, repeatedFixHash("t", "loc2", "click"), "locator change => different hash");
  assert.notEqual(a, repeatedFixHash("t", "loc", "fill"), "action change => different hash");
  assert.notEqual(a, repeatedFixHash("t2", "loc", "click"), "test change => different hash");
});

// ---------------------------------------------------------------------------
// The default export is wired to the wall clock and implements the contract.
// ---------------------------------------------------------------------------
test("default guardrail has the contract id/description", () => {
  assert.equal(repeatedFixGuardrail.id, "repeated-fix");
  assert.equal(typeof repeatedFixGuardrail.description, "string");
  assert.equal(typeof repeatedFixGuardrail.check, "function");
});
