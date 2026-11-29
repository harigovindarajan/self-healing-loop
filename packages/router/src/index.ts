/**
 * @shl/router — pure, synchronous routing of a Stage-2 classification to a downstream lane.
 *
 * No LLM, no I/O, no DB. The Router is the deterministic policy layer between the classifier
 * (which says *what kind* of failure this is, and how sure it is) and the executors (Healer,
 * Publisher, Reviewer, …). It answers a single question: *what lane does this go to?*
 *
 * Boundary: imports @shl/core ONLY (Bucket / BUCKETS). It does NOT import @shl/classifier — it
 * accepts a structural `RouterInput` ({ bucket, confidence }) so a `Stage2Classification` (or any
 * `Classification`) is assignable without coupling the two adapters. Enforced by dependency-cruiser.
 */
import type { Bucket } from "@shl/core";

/** The four downstream lanes a classified failure can be sent to. */
export type Route = "heal" | "quarantine" | "block" | "ticket";

/**
 * Confidence bands, shared with the classifier (refinement A): the Router reads the same numbers
 * the classifier was calibrated on, so a single dial moves the whole pipeline.
 *   confidence <  humanFloor          → escalate to a human (the case is too uncertain to act on)
 *   humanFloor ≤ confidence < autoFloor → suggest (act, but flag for human review)
 *   confidence ≥  autoFloor           → auto (act without review)
 */
export type RouterThresholds = { humanFloor: number; autoFloor: number };

/** Matches the classifier's DEFAULT_THRESHOLDS bands; kept local to honour the import boundary. */
export const DEFAULT_ROUTER_THRESHOLDS: RouterThresholds = { humanFloor: 0.6, autoFloor: 0.85 };

/** What the Router needs from a classification — a structural subset of Stage2Classification. */
export interface RouterInput {
  bucket: Bucket;
  confidence: number;
}

/** Which confidence band a score falls into, given the thresholds. */
export type ConfidenceBand = "escalate" | "suggest" | "auto";

/** The Router's full verdict: the lane, the band that justified it, and whether a human is needed. */
export interface Route2 {
  route: Route;
  band: ConfidenceBand;
  /** true when the case must go to a human first (low confidence escalation). */
  needsHuman: boolean;
}

/** Pure band lookup — exported so callers can reason about confidence without re-deriving it. */
export function confidenceBand(confidence: number, t: RouterThresholds): ConfidenceBand {
  if (confidence < t.humanFloor) return "escalate";
  if (confidence < t.autoFloor) return "suggest";
  return "auto";
}

/**
 * Map a Bucket to its base lane (design doc §05):
 *   locator-drift   → heal       (healable: the selector moved, regenerate it)
 *   real-regression → block      (the app genuinely broke; block the PR)
 *   timing-flake    → quarantine (non-deterministic; isolate, don't fail the build)
 *   environment     → ticket     (infra/resource problem; hand to a human owner)
 *   data            → ticket     (test-data problem; hand to a human owner)
 * Exhaustive over BUCKETS; the `never` makes a new Bucket a compile error here.
 */
function laneFor(bucket: Bucket): Route {
  switch (bucket) {
    case "locator-drift":
      return "heal";
    case "real-regression":
      return "block";
    case "timing-flake":
      return "quarantine";
    case "environment":
    case "data":
      return "ticket";
    default: {
      const _exhaustive: never = bucket;
      return _exhaustive;
    }
  }
}

/**
 * route — pure, no LLM, no I/O. Pick the lane from the bucket, then let the confidence band decide
 * the disposition: when confidence is below `humanFloor` the case is escalated to a human, and the
 * only lane that gets *overridden* is `heal` — an auto-heal we aren't confident in must not run
 * unattended, so it is downgraded to `quarantine` (isolate now, human heals later). block / ticket /
 * quarantine already terminate in human review, so a low score only sets `needsHuman`, not the lane.
 */
export function route(
  input: RouterInput,
  thresholds: RouterThresholds = DEFAULT_ROUTER_THRESHOLDS,
): Route2 {
  const band = confidenceBand(input.confidence, thresholds);
  const base = laneFor(input.bucket);
  if (band === "escalate") {
    return { route: base === "heal" ? "quarantine" : base, band, needsHuman: true };
  }
  return { route: base, band, needsHuman: false };
}
