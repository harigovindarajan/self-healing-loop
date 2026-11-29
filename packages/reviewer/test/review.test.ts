/**
 * Integration-style tests for the COMPOSED Reviewer — `review()` over the ordered 8-guardrail
 * pipeline. Where the per-guardrail tests prove each SRP unit in isolation, these prove the
 * COMPOSITION: that `review()` runs the real guardrail array, short-circuits on the first hard
 * failure, attributes the rejection to the right guardrail, and carries provenance through unchanged.
 *
 * Everything is injected onto a hand-built GuardrailContext — no network, no DB, no real spec run
 * (offline rule). `rerunSpec`, the prior-heals `loop` accessor, and the kill signals are fakes.
 *
 * Scenarios (one per guardrail-class the orchestrator depends on):
 *   - clean locator-drift heal          -> approved
 *   - >20-line diff                     -> rejected by guardrail 2 (diff-cap)
 *   - assertion weakening               -> rejected by guardrail 3 (assertion-strength)
 *   - heal masks a bug (clean rerun)    -> rerouted by guardrail 6 (heal-masks-a-bug)
 *   - PLAYWRIGHT_AGENTS_DISABLE=1       -> aborted by guardrail 8 (kill-switch), first + cheap
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bucket } from "@shl/core";
import { review, GUARDRAILS } from "../src/index.js";
import type {
  GuardrailContext,
  ProposedDiff,
  HealProvenance,
} from "../src/guardrails/types.js";

/**
 * A clean, realistic locator-drift heal context: swap one failed locator for a stable data-testid in
 * a spec file, with complete refinement-C provenance, no prior heals, kill signals clear, and a
 * rerun that still FAILS on the broken behaviour (so guardrail 6 deems the heal legitimate).
 *
 * Tests deep-clone this and mutate one slice to isolate a single guardrail, so the OTHER seven stay
 * benign and the rejection is unambiguously attributable.
 */
function cleanContext(): GuardrailContext {
  const diffText = [
    "diff --git a/tests/settings.spec.ts b/tests/settings.spec.ts",
    "--- a/tests/settings.spec.ts",
    "+++ b/tests/settings.spec.ts",
    "@@ -12,7 +12,7 @@",
    '-  await page.locator("#old-save").click();',
    '+  await page.locator("[data-testid=save]").click();',
  ].join("\n");

  const diff: ProposedDiff = {
    text: diffText,
    changedFiles: ["tests/settings.spec.ts"],
    addedLines: ['  await page.locator("[data-testid=save]").click();'],
    removedLines: ['  await page.locator("#old-save").click();'],
  };

  const provenance: HealProvenance = {
    model: "google/gemini-3-flash-preview",
    promptHash: "a".repeat(64),
    traceId: "trace-abc-123",
    confidence: 0.92,
    diff: diffText,
    priorHeals: [],
    reviewer: "reviewer-run-1",
  };

  return {
    diff,
    target: {
      testId: "settings.spec.ts > saves the selected theme",
      specFile: "settings.spec.ts",
      originalLocator: "#old-save",
      newLocator: "[data-testid=save]",
      action: "click",
    },
    classification: {
      bucket: "locator-drift" satisfies Bucket,
      confidence: 0.92,
      evidence: { rule: "locator-not-found", hits: ["#old-save"] },
      source: "heuristic",
    },
    provenance,
    // No prior heals -> repeated-fix guardrail clear.
    loop: { forTest: async () => [] },
    // Clean-app rerun still FAILS -> heal-masks-a-bug guardrail deems the heal legitimate.
    rerunSpec: async () => ({ passed: false }),
    // Both kill signals clear.
    killSignal: { envDisabled: () => false, dbFlag: async () => false },
  };
}

test("composition: GUARDRAILS holds all 8 SRP units with kill-switch first", () => {
  assert.equal(GUARDRAILS.length, 8, "the Reviewer composes exactly the 8 guardrails");
  assert.equal(GUARDRAILS[0]?.id, "kill-switch", "kill-switch must be checked first/cheaply");

  const ids = GUARDRAILS.map((g) => g.id).sort();
  assert.deepEqual(
    ids,
    [
      "append-only-audit",
      "assertion-strength",
      "auto-pr-only",
      "diff-cap",
      "heal-masks-a-bug",
      "kill-switch",
      "repeated-fix",
      "test-deletion-ban",
    ],
    "all 8 distinct guardrails are composed (none re-implemented, none missing)",
  );
});

test("GREEN: a clean locator-drift heal is approved by every guardrail", async () => {
  const ctx = cleanContext();
  const res = await review(ctx);

  assert.equal(res.approved, true, "a clean surgical locator heal must be approved");
  assert.equal(res.action, undefined);
  assert.equal(res.rejectedBy, undefined);
  // Every guardrail ran and every result was ok — full audit trail, no short-circuit.
  assert.equal(res.results.length, GUARDRAILS.length);
  assert.ok(res.results.every((r) => r.result.ok), "no guardrail flagged the clean heal");

  // Refinement C: provenance is carried through UNCHANGED (the Reviewer never trims it).
  assert.equal(ctx.provenance.traceId, "trace-abc-123");
  assert.equal(ctx.provenance.model, "google/gemini-3-flash-preview");
  assert.equal(ctx.provenance.promptHash.length, 64);
  assert.deepEqual(ctx.provenance.priorHeals, []);
});

test("REJECT: a >20-line diff is rejected by guardrail 2 (diff-cap)", async () => {
  const ctx = cleanContext();
  // 21 changed lines (cap is 20: added + removed) — a rewrite, not a surgical heal.
  ctx.diff.addedLines = Array.from({ length: 21 }, (_, i) => `  const x${i} = ${i};`);
  ctx.diff.removedLines = [];

  const res = await review(ctx);

  assert.equal(res.approved, false);
  assert.equal(res.rejectedBy, "diff-cap");
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /\b21\b/, "reason names the 21 changed lines");

  // Short-circuit: the rejecting guardrail is the LAST record (no later guardrail ran).
  assert.equal(res.results.at(-1)?.id, "diff-cap");
  assert.equal(res.results.at(-1)?.result.ok, false);
});

test("REJECT: an assertion-weakening heal is rejected by guardrail 3 (assertion-strength)", async () => {
  const ctx = cleanContext();
  // Downgrade a strong exact matcher to a loose one in a spec file: toEqual(...) -> toContain(...).
  ctx.diff.changedFiles = ["tests/settings.spec.ts"];
  ctx.diff.removedLines = ['  expect(savedTheme).toEqual("dark");'];
  ctx.diff.addedLines = ['  expect(savedTheme).toContain("dar");'];

  const res = await review(ctx);

  assert.equal(res.approved, false);
  assert.equal(res.rejectedBy, "assertion-strength");
  assert.equal(res.action, "block");
  assert.match(res.reason ?? "", /weaken|downgrad/i);
});

test("REROUTE: a heal that masks a bug is rerouted by guardrail 6 (heal-masks-a-bug)", async () => {
  const ctx = cleanContext();
  // Clean-app rerun PASSES after the locator-only heal -> the still-broken behaviour was masked.
  ctx.rerunSpec = async () => ({ passed: true });

  const res = await review(ctx);

  assert.equal(res.approved, false);
  assert.equal(res.rejectedBy, "heal-masks-a-bug");
  assert.equal(res.action, "reroute");
  assert.match(res.reason ?? "", /real-regression/, "rerouted to the real-regression bucket");

  // Every CHEAPER guardrail passed first; the expensive rerun-based one is the one that rejected.
  assert.equal(res.results.at(-1)?.id, "heal-masks-a-bug");
  assert.ok(
    res.results.slice(0, -1).every((r) => r.result.ok),
    "the masking heal cleared every guardrail except the proof-by-rerun one",
  );
});

test("ABORT: PLAYWRIGHT_AGENTS_DISABLE trips the kill-switch FIRST and cheaply", async () => {
  const ctx = cleanContext();
  ctx.killSignal = { envDisabled: () => true, dbFlag: async () => false };

  // Prove the kill-switch short-circuits BEFORE any expensive guardrail runs: if a later guardrail
  // touched the diff/rerun, these tripwires would throw and fail the test.
  let rerunTouched = false;
  ctx.rerunSpec = async () => {
    rerunTouched = true;
    return { passed: false };
  };
  let loopTouched = false;
  ctx.loop = {
    forTest: async () => {
      loopTouched = true;
      return [];
    },
  };

  const res = await review(ctx);

  assert.equal(res.approved, false);
  assert.equal(res.rejectedBy, "kill-switch");
  assert.equal(res.action, "abort");
  assert.match(res.reason ?? "", /PLAYWRIGHT_AGENTS_DISABLE|env/i);

  // Kill-switch is first AND alone: exactly one guardrail ran, the run hard-stopped immediately.
  assert.equal(res.results.length, 1, "kill-switch short-circuits before any other guardrail");
  assert.equal(res.results[0]?.id, "kill-switch");
  assert.equal(rerunTouched, false, "no spec rerun once the kill-switch tripped");
  assert.equal(loopTouched, false, "no prior-heals lookup once the kill-switch tripped");
});
