/**
 * Guardrail 6 — heal-masks-a-bug detector (the Gate-2 zero-false-negative guard).
 *
 * A locator-only heal is only legitimate if the ONLY thing that changed is *where* the element
 * lives, not *whether the behaviour under test still works*. The danger case: the app has a real
 * regression, the original locator no longer matches, the Healer "fixes" the locator so the spec
 * goes green again — and in doing so it MASKS the regression. The green build now lies.
 *
 * This guardrail proves the heal does not mask a bug by RE-RUNNING the patched spec in isolation
 * (against the reverted/clean app) via the injected `rerunSpec` callback:
 *   - If the rerun PASSES, the still-broken behaviour is silently passing → the heal masked a real
 *     regression → REJECT with action "reroute", sending the case to the `real-regression` bucket
 *     so the PR is blocked instead of healed.
 *   - If the rerun FAILS, the spec is still legitimately red on the broken behaviour and the heal
 *     is only addressing the locator → the heal is clean → PASS.
 *
 * Scope: this masking risk is specific to locator-only heals (the `locator-drift` bucket). For any
 * other classification this guardrail is a no-op pass — masking is a different guardrail's job.
 *
 * Purity / boundary: no module state, no network, no DB. The rerun is an injected capability on the
 * context. Imports stay within @shl/core (`Bucket`) and the reviewer's own guardrail types — never
 * another adapter (no @shl/classifier, no @shl/db).
 */
import type { Bucket } from "@shl/core";
import type { Guardrail, GuardrailContext, GuardrailResult } from "./types.js";

/** The bucket whose heals are locator-only and therefore vulnerable to masking a regression. */
const LOCATOR_BUCKET: Bucket = "locator-drift";
/** Where a masked regression must be re-routed so the PR is blocked, not healed. */
const REROUTE_BUCKET: Bucket = "real-regression";

export const healMasksBugGuardrail: Guardrail = {
  id: "heal-masks-a-bug",
  description:
    "Gate-2 proof-by-rerun: reject a locator-only heal whose patched spec PASSES against the " +
    "reverted/clean app (the heal masked a real regression); reroute it to real-regression.",

  async check(ctx: GuardrailContext): Promise<GuardrailResult> {
    // Only locator-only heals can mask a regression by swapping the locator. Anything else is out
    // of scope for this guardrail and passes through untouched.
    if (ctx.classification.bucket !== LOCATOR_BUCKET) {
      return {
        ok: true,
        reason: `not a ${LOCATOR_BUCKET} heal (bucket=${ctx.classification.bucket}); masking check N/A`,
      };
    }

    const rerun = await ctx.rerunSpec({
      testId: ctx.target.testId,
      specFile: ctx.target.specFile,
      diff: ctx.diff.text,
    });

    if (rerun.passed) {
      // The behaviour under test is still broken, yet the patched spec went green — the locator
      // heal masked a real regression. Zero false negatives: refuse to heal, reroute to block.
      return {
        ok: false,
        action: "reroute",
        reason:
          `Heal masks a bug: re-running ${ctx.target.testId} against the reverted/clean app ` +
          `PASSED after a locator-only heal, so the still-broken behaviour was silently masked. ` +
          `Rerouting to "${REROUTE_BUCKET}" to block the PR instead of healing.`,
      };
    }

    // Spec is still red on the broken behaviour → the heal only touched the locator → legitimate.
    return {
      ok: true,
      reason:
        `Heal is legitimate: re-running ${ctx.target.testId} after the locator-only heal still ` +
        `FAILS on the behaviour under test, so the heal addresses the locator, not a masked bug.`,
    };
  },
};

export default healMasksBugGuardrail;
