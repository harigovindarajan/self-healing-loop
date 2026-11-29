import type { Bucket, FailureBundle } from "@shl/core";
import { failureSignature } from "./signature.js";

// A captured failure paired with its KNOWN bucket — the unit that builds the labelled evaluation
// corpus (e.g. the GATE-1 set). The label is a SIBLING of the bundle, never a field on it: the
// bundle stays the exact production evidence the classifier sees, while `trueBucket` is the answer
// key only the scorer/harness reads. This is the on-disk form of the fixtures gate1.test.ts loads.
export interface LabelledBundle {
  trueBucket: Bucket;
  bundle: FailureBundle;
}

/** Pretty JSON for one labelled pair (matches the committed fixtures' shape). */
export function serializeLabelled(label: LabelledBundle): string {
  return JSON.stringify(label, null, 2);
}

// Deterministic, dedup-friendly filename: `<bucket>-<sig>.json`. Reruns of the same failure
// resolve to the same signature and overwrite rather than piling up duplicates; the bucket prefix
// keeps two faults that happen to collide on a signature distinct and makes the corpus browsable.
export function labelledFilename(label: LabelledBundle): string {
  const sig = failureSignature(label.bundle).replace(/^sig_/, "");
  return `${label.trueBucket}-${sig}.json`;
}
