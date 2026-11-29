import { createHash } from "node:crypto";
import type { FailureBundle } from "@shl/core";

// A stable, discriminative fingerprint for a failure. Stable so repeated occurrences of the same
// failure accrue in `flake_signatures` (the Harvester keys on this same function); discriminative
// so two different locator drifts in the same spec get distinct signatures. Volatile tokens
// (numbers, timeouts, uuids, paths) are normalised out so run-to-run noise doesn't fork the hash.

// Mirror the collector's ANSI stripper rather than importing it (keeps @shl/collector out of the
// classifier's dep graph — the classifier stays consumable without Playwright).
const ANSI = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEXADDR = /0x[0-9a-f]+/gi;
const PATHy = /(?:\/[\w.-]+){2,}/g; // absolute-ish paths and line:col tails live here
const MS = /\b\d+\s*ms\b/gi;
const NUM = /\b\d+\b/g;
const WS = /\s+/g;

function normalizeMessage(message: string | undefined): string {
  return (message ?? "")
    .replace(ANSI, "")
    .toLowerCase()
    .replace(UUID, "<uuid>")
    .replace(HEXADDR, "<addr>")
    .replace(PATHy, "<path>")
    .replace(MS, "<ms>")
    .replace(NUM, "<n>")
    .replace(WS, " ")
    .trim()
    .slice(0, 400);
}

function stripQuery(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

/** Deterministic `sig_<16 hex>` fingerprint for a failure bundle. */
export function failureSignature(bundle: FailureBundle): string {
  const netKeys = bundle.networkFailures
    .map((n) => `${n.method} ${stripQuery(n.url)} ${n.status ?? "ERR"}`)
    .sort()
    .join("|");
  const parts = [
    bundle.specFile,
    bundle.title,
    bundle.failedLocator ?? "",
    normalizeMessage(bundle.error.message),
    netKeys,
  ];
  const hash = createHash("sha256").update(parts.join("")).digest("hex");
  return "sig_" + hash.slice(0, 16);
}
