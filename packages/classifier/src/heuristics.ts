import type { Bucket, FailureBundle } from "@shl/core";

export interface Classification {
  bucket: Bucket;
  confidence: number;
  // Why this bucket — the rule that fired and the evidence it keyed on.
  evidence: { rule: string; hits: string[] };
}

// Stage-1 heuristics — NO LLM. Ordered rules, most-specific first. The design routes anything
// below the heuristic floor (≥0.85) to the LLM (stage 2, step 6); here we only label and
// score so the confusion matrix shows where heuristics suffice and where they don't.

const RESOURCE_ERROR =
  /is not JSON|Failed to (?:load|fetch)|net::ERR|HTTP\s+(?:4|5)\d\d|\b404\b|ERR_/i;
// The app threw while *processing* data it did fetch (e.g. an empty word list crashes the
// generator). This is the bad-/empty-data signature, distinct from a missing resource (RESOURCE_ERROR,
// → environment) and from a pure selector timeout (no crash, → locator-drift). Deliberately narrow:
// a runtime type/reference crash, NOT a wrong computed value (that's real-regression, rule 4).
// Also the app REJECTING what it fetched: a failed integrity/schema check on its data is the same
// bad-data cause, caught one step earlier than a crash.
const DATA_CRASH =
  /Cannot read propert(?:y|ies) of (?:undefined|null)|undefined is not an object|is not a function|is not iterable|is not defined|Integrity check failed|ZodError|failed schema validation/i;
const VALUE_MISMATCH = /Expected(?: pattern| string| value)?:.*\n?.*Received(?: string| value)?:|toBe|toEqual|toHaveText/i;
// The test itself could not reach the app: a navigation/request error in the failure message.
const NETWORK_ERROR_MESSAGE = /net::ERR_\w+/;
// Playwright's wording when a locator assertion found nothing (so its "Received" is no value).
const NOT_FOUND = /element\(s\) not found|<element\(s\) not found>/i;

export function classify(bundle: FailureBundle): Classification {
  const msg = bundle.error.message ?? "";
  const consoleBlob = bundle.consoleErrors.join("\n");
  const hasNetworkFailure = bundle.networkFailures.length > 0;
  const resourceConsole = RESOURCE_ERROR.test(consoleBlob);
  const loc = bundle.failedLocator ?? "";

  // 1. Rerun passed → flake. The canonical, highest-confidence flake signal.
  if (bundle.rerunPassed === true) {
    return {
      bucket: "timing-flake",
      confidence: 0.9,
      evidence: { rule: "rerun-passed", hits: ["isolated rerun passed"] },
    };
  }

  // 2. A failed/parse-erroring resource fetch → environment (infra/resource). This is checked
  //    before locator-drift (rule 5), so it relies on `networkFailures` being app-origin only —
  //    the recorder scopes it to same-origin requests, so a stray third-party 4xx during a
  //    genuine locator-drift test can't pull it into this bucket.
  const networkMessage = NETWORK_ERROR_MESSAGE.exec(msg)?.[0];
  if (hasNetworkFailure || resourceConsole || networkMessage) {
    const hits = [
      ...bundle.networkFailures.map((n) => `${n.status ?? "ERR"} ${n.url}`),
      ...(resourceConsole ? ["console: resource/JSON fetch error"] : []),
      ...(networkMessage ? [`error: ${networkMessage}`] : []),
    ];
    return { bucket: "environment", confidence: 0.8, evidence: { rule: "resource-fetch", hits } };
  }

  // 3. The fetch succeeded but the app crashed *processing* the data (empty/malformed dataset
  //    → a runtime crash in the app's own code, e.g. the word generator reading undefined). This
  //    is the bad-data signature. It is checked before the locator rule so a child-selector that
  //    times out *because the data was empty* (`#words .word`) lands in `data`, while the very same
  //    selector timing out on a present-but-renamed hook (no crash) falls through to locator-drift.
  if (DATA_CRASH.test(consoleBlob)) {
    return {
      bucket: "data",
      confidence: 0.85,
      evidence: {
        rule: "data-processing-crash",
        hits: bundle.consoleErrors.filter((c) => DATA_CRASH.test(c)).slice(0, 3),
      },
    };
  }

  // 4. A value-mismatch assertion on a present element → real product regression.
  //    Match a "Received:" carrying a real, non-zero, non-empty value (a wrong product output);
  //    the negative lookaheads deliberately exclude "Received: 0" / empty. (A trailing
  //    `|| /Received:/.test(msg)` here previously subsumed this and made the lookaheads dead code.)
  //    A locator in the message doesn't make it drift when the assertion RECEIVED a value from it:
  //    the element was found and holds the wrong thing (toHaveAttribute "0" → "2").
  const receivedWrong = /Received(?: string| value)?:\s*("?)(?!0\b)(?!"")\S/i.test(msg);
  const located = !loc || !NOT_FOUND.test(msg);
  if (VALUE_MISMATCH.test(msg) && receivedWrong && located) {
    return {
      bucket: "real-regression",
      confidence: 0.75,
      evidence: { rule: "value-mismatch", hits: [firstLine(msg)] },
    };
  }

  // 5. A specific UI hook stopped resolving (timeout on a locator) → locator drift.
  if (loc) {
    return {
      bucket: "locator-drift",
      confidence: 0.7,
      evidence: { rule: "locator-timeout", hits: [loc] },
    };
  }

  // 6. Fallback: unclear — lowest confidence, below the auto-action floor.
  return {
    bucket: "real-regression",
    confidence: 0.3,
    evidence: { rule: "fallback", hits: [firstLine(msg)] },
  };
}

function firstLine(s: string): string {
  return s.split("\n")[0]?.slice(0, 120) ?? "";
}
