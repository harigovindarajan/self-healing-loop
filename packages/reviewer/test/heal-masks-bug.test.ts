/**
 * Tests for Guardrail 6 — heal-masks-a-bug detector (Gate-2 zero-false-negative).
 *
 * Everything the guardrail needs is injected on a hand-built GuardrailContext: no real network, no
 * real DB, no real spec run. The only capability this guardrail exercises is `rerunSpec`, which we
 * fake to return a scripted RerunResult and to record the args it was called with.
 *
 *   RED   : rerunSpec reveals the patched spec PASSES against the clean app → the locator heal
 *           masked a real regression → MUST reject with action "reroute".
 *   GREEN : the patched spec still FAILS on the broken behaviour → the heal is locator-only and
 *           legitimate → MUST pass.
 *   Plus  : a non-locator-drift heal short-circuits to a pass WITHOUT touching rerunSpec.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bucket } from "@shl/core";
import { healMasksBugGuardrail } from "../src/guardrails/heal-masks-bug.js";
import type {
  GuardrailContext,
  RerunSpecArgs,
  RerunResult,
} from "../src/guardrails/types.js";

/** Records calls and replays a scripted rerun outcome. */
function fakeRerun(passed: boolean) {
  const calls: RerunSpecArgs[] = [];
  const rerunSpec = async (args: RerunSpecArgs): Promise<RerunResult> => {
    calls.push(args);
    return { passed };
  };
  return { rerunSpec, calls };
}

/** A throwing rerun proves the guardrail short-circuits before ever rerunning for non-locator buckets. */
const explodingRerun = async (): Promise<RerunResult> => {
  throw new Error("rerunSpec must not be called for non-locator-drift heals");
};

/** Build a minimal, fully-injected context; `bucket` + the rerun callback are the knobs that matter. */
function makeCtx(
  bucket: Bucket,
  rerunSpec: GuardrailContext["rerunSpec"],
): GuardrailContext {
  const diffText = "--- a/settings.spec.ts\n+++ b/settings.spec.ts\n-old(loc)\n+new(loc)\n";
  return {
    diff: {
      text: diffText,
      changedFiles: ["tests/settings.spec.ts"],
      addedLines: ["new(loc)"],
      removedLines: ["old(loc)"],
    },
    target: {
      testId: "settings.spec.ts > saves the theme",
      specFile: "settings.spec.ts",
      originalLocator: "#old-save",
      newLocator: "[data-testid=save]",
      action: "click",
    },
    classification: {
      bucket,
      confidence: 0.9,
      evidence: { rule: "locator-not-found", hits: ["#old-save"] },
      source: "heuristic",
    },
    provenance: {
      model: "heuristic",
      promptHash: "",
      traceId: "trace-1",
      confidence: 0.9,
      diff: diffText,
      priorHeals: [],
      reviewer: "test-run",
    },
    // Guardrail 5/8 capabilities are present but irrelevant here; stub them so the context is valid.
    loop: { forTest: async () => [] },
    rerunSpec,
    killSignal: { envDisabled: () => false, dbFlag: async () => false },
  };
}

test("contract: id + description are stable and present", () => {
  assert.equal(healMasksBugGuardrail.id, "heal-masks-a-bug");
  assert.ok(healMasksBugGuardrail.description.length > 0);
});

test("RED — rerun PASSES after a locator-only heal → masked regression → reject + reroute", async () => {
  const { rerunSpec, calls } = fakeRerun(true); // clean-app rerun is GREEN ⇒ behaviour silently masked
  const ctx = makeCtx("locator-drift", rerunSpec);

  const res = await healMasksBugGuardrail.check(ctx);

  assert.equal(res.ok, false, "a masking heal must be rejected");
  assert.equal(res.action, "reroute", "masked regression must be rerouted, not merged");
  assert.match(res.reason ?? "", /real-regression/, "reroute target named in the reason");
  assert.match(res.reason ?? "", /mask/i, "reason explains the heal masked a bug");

  // It actually re-ran, and re-ran the right spec with the proposed diff applied.
  assert.equal(calls.length, 1, "the guardrail must rerun the spec to prove non-masking");
  assert.equal(calls[0]?.testId, ctx.target.testId);
  assert.equal(calls[0]?.specFile, ctx.target.specFile);
  assert.equal(calls[0]?.diff, ctx.diff.text, "rerun exercises the proposed patch");
});

test("GREEN — rerun still FAILS on the broken behaviour → locator-only heal is legitimate → pass", async () => {
  const { rerunSpec, calls } = fakeRerun(false); // clean-app rerun is RED ⇒ nothing was masked
  const ctx = makeCtx("locator-drift", rerunSpec);

  const res = await healMasksBugGuardrail.check(ctx);

  assert.equal(res.ok, true, "a legitimate locator-only heal must pass");
  assert.equal(res.action, undefined, "a passing guardrail carries no action");
  assert.match(res.reason ?? "", /legitimate/i);
  assert.equal(calls.length, 1, "it must still rerun to earn the pass (proof, not assumption)");
});

test("non-locator-drift heal short-circuits to pass WITHOUT rerunning", async () => {
  // explodingRerun throws if touched — proves the masking check is scoped to locator-drift.
  const ctx = makeCtx("timing-flake", explodingRerun);

  const res = await healMasksBugGuardrail.check(ctx);

  assert.equal(res.ok, true);
  assert.equal(res.action, undefined);
  assert.match(res.reason ?? "", /N\/A|not a locator-drift/i);
});
