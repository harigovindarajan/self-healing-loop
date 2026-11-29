import { test } from "node:test";
import assert from "node:assert/strict";
import { BUCKETS, type Bucket } from "@shl/core";
import {
  route,
  confidenceBand,
  DEFAULT_ROUTER_THRESHOLDS,
  type Route,
  type ConfidenceBand,
  type RouterThresholds,
} from "../src/index.js";

// The base lane every bucket maps to at/above autoFloor (no escalation). This table is the
// contract from the plan; the tests below derive the full bucket × band matrix from it.
const BASE_LANE: Record<Bucket, Route> = {
  "locator-drift": "heal",
  "real-regression": "block",
  "timing-flake": "quarantine",
  environment: "ticket",
  data: "ticket",
};

const T = DEFAULT_ROUTER_THRESHOLDS; // { humanFloor: 0.6, autoFloor: 0.85 }

// Confidence sweep: every band boundary is probed just-below / at / just-above 0.6 and 0.85,
// plus the interior of each band and the [0,1] extremes. nextDown/nextUp give the closest
// representable doubles so "just below 0.6" is a real epsilon, not a hand-picked 0.59.
const justBelow = (x: number) => {
  let d = 1e-12;
  while (x - d >= x) d *= 2; // guard against underflow-to-zero on the step
  return x - d;
};
const justAbove = (x: number) => {
  let d = 1e-12;
  while (x + d <= x) d *= 2;
  return x + d;
};

const bandCases: { c: number; band: ConfidenceBand; label: string }[] = [
  { c: 0, band: "escalate", label: "0 (floor)" },
  { c: 0.3, band: "escalate", label: "0.3 (mid escalate)" },
  { c: justBelow(0.6), band: "escalate", label: "just below 0.6" },
  { c: 0.6, band: "suggest", label: "at 0.6 (humanFloor, inclusive)" },
  { c: justAbove(0.6), band: "suggest", label: "just above 0.6" },
  { c: 0.7, band: "suggest", label: "0.7 (mid suggest)" },
  { c: justBelow(0.85), band: "suggest", label: "just below 0.85" },
  { c: 0.85, band: "auto", label: "at 0.85 (autoFloor, inclusive)" },
  { c: justAbove(0.85), band: "auto", label: "just above 0.85" },
  { c: 0.95, band: "auto", label: "0.95 (mid auto)" },
  { c: 1, band: "auto", label: "1 (ceiling)" },
];

// --- confidenceBand: pure band classification at every boundary --------------------------------

for (const { c, band, label } of bandCases) {
  test(`confidenceBand(${label}) => ${band}`, () => {
    assert.equal(confidenceBand(c, T), band);
  });
}

test("confidenceBand boundaries are inclusive on the floor (>=), exclusive below", () => {
  // humanFloor and autoFloor each belong to the *higher* band.
  assert.equal(confidenceBand(T.humanFloor, T), "suggest");
  assert.equal(confidenceBand(T.autoFloor, T), "auto");
  assert.equal(confidenceBand(justBelow(T.humanFloor), T), "escalate");
  assert.equal(confidenceBand(justBelow(T.autoFloor), T), "suggest");
});

// --- route: exhaustive bucket × band matrix ----------------------------------------------------

// Sanity: the local table covers exactly the canonical bucket set, so adding a Bucket without
// updating these tests fails here rather than silently skipping coverage.
test("BASE_LANE covers every Bucket in BUCKETS exactly once", () => {
  assert.deepEqual(Object.keys(BASE_LANE).sort(), [...BUCKETS].sort());
  assert.equal(Object.keys(BASE_LANE).length, BUCKETS.length);
});

for (const bucket of BUCKETS) {
  const base = BASE_LANE[bucket];
  for (const { c, band, label } of bandCases) {
    const expectedNeedsHuman = band === "escalate";
    // Only an auto-heal we aren't sure of is overridden (heal -> quarantine); all other lanes keep
    // their base lane and merely flag needsHuman when escalated.
    const expectedRoute: Route =
      band === "escalate" && base === "heal" ? "quarantine" : base;

    test(`route(${bucket} @ ${label}) => ${expectedRoute} [band=${band}, needsHuman=${expectedNeedsHuman}]`, () => {
      const r = route({ bucket, confidence: c });
      assert.equal(r.route, expectedRoute);
      assert.equal(r.band, band);
      assert.equal(r.needsHuman, expectedNeedsHuman);
    });
  }
}

// --- per-bucket lane intent (auto band, the un-overridden mapping) ------------------------------

test("locator-drift heals when confident (auto band)", () => {
  assert.equal(route({ bucket: "locator-drift", confidence: 0.9 }).route, "heal");
});
test("locator-drift is quarantined (not healed) when escalated", () => {
  const r = route({ bucket: "locator-drift", confidence: 0.5 });
  assert.equal(r.route, "quarantine");
  assert.equal(r.needsHuman, true);
});
test("real-regression always blocks the PR, in every band", () => {
  for (const { c } of bandCases) {
    assert.equal(route({ bucket: "real-regression", confidence: c }).route, "block");
  }
});
test("timing-flake always quarantines, in every band", () => {
  for (const { c } of bandCases) {
    assert.equal(route({ bucket: "timing-flake", confidence: c }).route, "quarantine");
  }
});
test("environment and data both file a ticket, in every band", () => {
  for (const bucket of ["environment", "data"] as const) {
    for (const { c } of bandCases) {
      assert.equal(route({ bucket, confidence: c }).route, "ticket");
    }
  }
});

// --- needsHuman is exactly the escalate band, lane-independent ---------------------------------

test("needsHuman is true iff confidence is below humanFloor, for every bucket", () => {
  for (const bucket of BUCKETS) {
    assert.equal(route({ bucket, confidence: justBelow(T.humanFloor) }).needsHuman, true);
    assert.equal(route({ bucket, confidence: T.humanFloor }).needsHuman, false);
    assert.equal(route({ bucket, confidence: 1 }).needsHuman, false);
  }
});

// --- calibratability: custom thresholds shift the bands -----------------------------------------

test("custom thresholds move both boundaries (Router stays a single dial)", () => {
  const strict: RouterThresholds = { humanFloor: 0.7, autoFloor: 0.95 };
  // 0.9 is auto under defaults but only suggest under the stricter autoFloor.
  assert.equal(route({ bucket: "locator-drift", confidence: 0.9 }).band, "auto");
  assert.equal(route({ bucket: "locator-drift", confidence: 0.9 }, strict).band, "suggest");
  // 0.65 is suggest under defaults but escalates under the stricter humanFloor.
  assert.equal(route({ bucket: "locator-drift", confidence: 0.65 }).band, "suggest");
  const r = route({ bucket: "locator-drift", confidence: 0.65 }, strict);
  assert.equal(r.band, "escalate");
  assert.equal(r.route, "quarantine"); // heal downgraded under escalation
  assert.equal(r.needsHuman, true);
});

test("default thresholds match the classifier's bands (0.6 / 0.85)", () => {
  assert.deepEqual(DEFAULT_ROUTER_THRESHOLDS, { humanFloor: 0.6, autoFloor: 0.85 });
});

// --- structural compatibility with Stage2Classification ----------------------------------------

test("route accepts a Stage2Classification-shaped object (extra fields ignored)", () => {
  // Mimics the classifier's Stage2Classification surface without importing the adapter.
  const classification = {
    bucket: "locator-drift" as Bucket,
    confidence: 0.92,
    evidence: { rule: "selector-not-found", hits: ["#words"] },
    source: "llm" as const,
    provenance: { model: "gemini-3-flash-preview", promptHash: "abc" },
  };
  assert.equal(route(classification).route, "heal");
});
