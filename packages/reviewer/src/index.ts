/**
 * @shl/reviewer — COMPOSES the 8 single-responsibility guardrails over a proposed heal.
 *
 * Refinement B made literal: each guardrail is an independent SRP unit authored BEFORE this
 * Reviewer (see ./guardrails/*). The Reviewer does NOT re-implement or "give birth to" any of them —
 * it composes an ORDERED array of the already-built `Guardrail` values and runs them in sequence.
 *
 * Ordering is deliberate:
 *   1. kill-switch          — the cheap emergency brake. Checked FIRST so a tripped global flag
 *                             hard-aborts the run before any expensive guardrail (ts-morph parse,
 *                             spec rerun, prior-heal lookup) does work.
 *   2. append-only-audit    — provenance must be complete before we spend effort reviewing a heal
 *                             whose audit trail is already trimmed (refinement C is non-negotiable).
 *   3. auto-pr-only         — cheap string scan: a heal may only ever open a DRAFT PR.
 *   4. diff-cap             — cheap line count: a surgical heal, not a rewrite.
 *   5. test-deletion-ban    — ts-morph: never make a test pass by deleting it.
 *   6. assertion-strength   — ts-morph: never make a test pass by weakening its assertions.
 *   7. repeated-fix         — injected prior-heals lookup: stop thrash loops.
 *   8. heal-masks-a-bug     — the most expensive (a spec rerun); proves the heal didn't mask a bug.
 *
 * Short-circuit semantics: `review()` runs the guardrails in order and STOPS at the first hard
 * failure (`ok:false`), returning that guardrail's `action`/`reason` as the decision. A clean run
 * (every guardrail `ok:true`) is approved.
 *
 * Refinement C (no YAGNI on provenance): the Reviewer carries the full, untrimmed `provenance`
 * straight through — it only ADDS its own verdict under `provenance.reviewer` semantics via the
 * returned `ReviewResult`, and never trims or rewrites any other provenance field.
 *
 * Boundary: @shl/reviewer is an adapter, so this module imports @shl/core (transitively, via the
 * guardrail contract) and the package's OWN guardrails ONLY — never another adapter. The orchestrator
 * (the one package allowed to see multiple adapters) wires a real `Stage2Classification`,
 * `loopClient`, rerun runner, and kill-signal into the `GuardrailContext`; here everything is the
 * injected, fakeable contract, so the Reviewer is fully offline-testable.
 */
import type {
  Guardrail,
  GuardrailContext,
  GuardrailResult,
} from "./guardrails/types.js";

import { killSwitch } from "./guardrails/kill-switch.js";
import { appendOnlyAuditGuardrail } from "./guardrails/append-only-audit.js";
import { autoPrOnly } from "./guardrails/auto-pr-only.js";
import { diffCapGuardrail } from "./guardrails/diff-cap.js";
import { testDeletionBan } from "./guardrails/test-deletion-ban.js";
import { assertionLinter } from "./guardrails/assertion-linter.js";
import { repeatedFixGuardrail } from "./guardrails/repeated-fix.js";
import { healMasksBugGuardrail } from "./guardrails/heal-masks-bug.js";

export const PACKAGE_NAME = "@shl/reviewer" as const;

/**
 * The ordered guardrail pipeline the Reviewer composes. Order = the documented cheap-first,
 * kill-switch-first sequence above. A calibrated pipeline can pass its own array to {@link review}
 * (e.g. with `makeDiffCapGuardrail(n)` swapped in) — the default is exported so the orchestrator and
 * tests share ONE canonical composition rather than re-deriving it (refinement A: behaviour is
 * configured by passing values, never by mutating these module bindings).
 */
export const GUARDRAILS: ReadonlyArray<Guardrail> = [
  killSwitch, // 8 — cheapest, must run first to honour a global stop.
  appendOnlyAuditGuardrail, // 7 — provenance complete before we review further.
  autoPrOnly, // 1 — draft-PR-only string scan.
  diffCapGuardrail, // 2 — diff-size cap.
  testDeletionBan, // 4 — never delete a test.
  assertionLinter, // 3 — never weaken an assertion.
  repeatedFixGuardrail, // 5 — stop thrash loops.
  healMasksBugGuardrail, // 6 — most expensive: prove the heal didn't mask a bug.
];

/**
 * One entry in the per-guardrail audit trail: the guardrail's id (so the decision is attributable to
 * a named SRP unit) plus the exact `GuardrailResult` it returned.
 */
export interface GuardrailRunRecord {
  /** The id of the guardrail that produced this result (e.g. "diff-cap"). */
  id: string;
  /** The verdict that guardrail returned for this heal. */
  result: GuardrailResult;
}

/**
 * The Reviewer's composed verdict over a heal.
 *  - `approved`   : true only when EVERY guardrail returned `ok:true`.
 *  - `results`    : the per-guardrail audit trail, in execution order, up to and INCLUDING the first
 *                   rejecting guardrail (short-circuit). Surfaced into the draft-PR artifact.
 *  - `action`     : the rejecting guardrail's action ("reject" | "reroute" | "ticket" | "block" |
 *                   "abort"); absent when approved.
 *  - `rejectedBy` : the id of the guardrail that rejected; absent when approved.
 *  - `reason`     : the rejecting guardrail's human-readable justification; absent when approved.
 */
export interface ReviewResult {
  approved: boolean;
  results: GuardrailRunRecord[];
  action?: GuardrailResult["action"];
  rejectedBy?: string;
  reason?: string;
}

/**
 * Run the composed guardrail pipeline over a heal context and return the Reviewer's verdict.
 *
 * Guardrails run IN ORDER. The first `ok:false` short-circuits the run: no later (more expensive)
 * guardrail executes, and its `action`/`reason`/id become the rejection. If every guardrail passes,
 * the heal is approved with the full per-guardrail audit trail.
 *
 * Provenance is carried through UNCHANGED (refinement C): this function reads `ctx.provenance` but
 * never mutates it; the Reviewer's own contribution is its returned verdict, which the orchestrator
 * stamps onto `provenance.reviewer` downstream.
 *
 * @param ctx        Fully-injected heal context (diff, target, classification, provenance + the
 *                   fakeable loop/rerun/kill capabilities).
 * @param guardrails The ordered guardrail array to run; defaults to {@link GUARDRAILS}. Passing a
 *                   value recalibrates the pipeline without mutating module state (refinement A).
 */
export async function review(
  ctx: GuardrailContext,
  guardrails: ReadonlyArray<Guardrail> = GUARDRAILS,
): Promise<ReviewResult> {
  const results: GuardrailRunRecord[] = [];

  for (const guardrail of guardrails) {
    const result = await guardrail.check(ctx);
    results.push({ id: guardrail.id, result });

    if (!result.ok) {
      // First hard failure wins: short-circuit so no later, more expensive guardrail runs.
      return {
        approved: false,
        results,
        action: result.action,
        rejectedBy: guardrail.id,
        reason: result.reason,
      };
    }
  }

  // Every guardrail passed — the heal may open a draft PR.
  return { approved: true, results };
}

// The Guardrail contract — defined before any concrete guardrail (refinement B) so the parallel
// guardrail authors and the Reviewer compose against one shared shape.
export type {
  Guardrail,
  GuardrailResult,
  GuardrailContext,
  ClassificationView,
  ProposedDiff,
  HealTarget,
  HealProvenance,
  PriorHeal,
  PriorHealsAccessor,
  RerunSpecArgs,
  RerunResult,
  KillSwitch,
} from "./guardrails/types.js";
