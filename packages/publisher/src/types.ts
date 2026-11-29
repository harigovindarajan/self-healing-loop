/**
 * Publisher contracts — the shapes the Publisher consumes and produces.
 *
 * Boundary (dependency-cruiser `no-adapter-to-adapter`): @shl/publisher is an adapter, so it may
 * import @shl/core ONLY — never @shl/healer / @shl/reviewer / @shl/classifier. The full provenance
 * and the reviewer's verdict therefore arrive here as STRUCTURAL shapes declared in this module.
 * They are byte-for-byte the public fields of the Healer's / Reviewer's `HealProvenance` and the
 * Reviewer's `ReviewResult` / `GuardrailRunRecord`, so the orchestrator (the one package allowed to
 * see every adapter) passes a real `HealProvenance` + `ReviewResult` and they satisfy these types
 * with zero coupling.
 *
 * Refinement C (no YAGNI on provenance/audit): every provenance field — model, promptHash,
 * crossModel, traceId, confidence, diff, priorHeals, reviewer — is carried through to the PR body
 * and the persisted artifact UNTRIMMED. Nothing here drops a field.
 */
import type { Bucket } from "@shl/core";

/**
 * A previously-persisted `heals` row carried as decision-time evidence. Structurally matches the
 * Reviewer's `PriorHeal` (and the `heals` table columns) so a real value is assignable with no
 * @shl/db / @shl/reviewer coupling.
 */
export interface PriorHeal {
  healId: string;
  testId: string;
  originalLocator: string;
  newLocator: string;
  /** "pending" | "merged" | "reverted" | "edited-merged" | "rejected". */
  outcome: string;
  /** ISO-8601 timestamp of when the prior heal was created. */
  createdAt: string;
}

/**
 * FULL provenance carried end-to-end (refinement C). Structural mirror of the Healer's /
 * Reviewer's `HealProvenance` — the same triple the classifier emits ({model, promptHash,
 * crossModel?}) extended with the heal-time audit fields the `heals` row and the PR write-up need.
 */
export interface HealProvenance {
  /** Model that produced the heal/verdict (heals.model_version), or "heuristic". */
  model: string;
  /** sha256 of the system+user prompt (heals.prompt_hash); "" on the heuristic path. */
  promptHash: string;
  /** Secondary model id, present only when a cross-check ran. */
  crossModel?: string;
  /** Trace reference for the originating failure (heals.trace_id). */
  traceId: string;
  /** Classifier confidence that gated this heal (heals.classifier_confidence). */
  confidence: number;
  /** The proposed unified diff / patch text — the same text the guardrails inspected. */
  diff: string;
  /** Prior heals for this test at decision time — the evidence guardrail 5 acted on. */
  priorHeals: PriorHeal[];
  /** Identifier of the reviewer (agent id / pipeline run) that composed the guardrails. */
  reviewer: string;
}

/**
 * The classifier's reasoning for this failure — bucket + confidence + the rule/evidence that fired.
 * Structural subset of @shl/classifier's `Stage2Classification` (no import of that adapter).
 */
export interface ClassifierReasoning {
  /** The bucket the classifier assigned. */
  bucket: Bucket;
  /** Classifier confidence in that bucket, in [0, 1]. */
  confidence: number;
  /** Which layer produced the verdict: "heuristic" | "llm" | "cross-check". */
  source?: string;
  /** Why this bucket — the rule that fired and the evidence it keyed on. */
  evidence: { rule: string; hits: string[] };
}

/** One entry in the Reviewer's per-guardrail audit trail. Mirrors `GuardrailRunRecord`. */
export interface GuardrailRunRecord {
  /** The id of the guardrail that produced this result (e.g. "diff-cap"). */
  id: string;
  /** The verdict that guardrail returned. */
  result: {
    ok: boolean;
    reason?: string;
    action?: "reject" | "reroute" | "ticket" | "block" | "abort";
  };
}

/**
 * The Reviewer's composed verdict over the heal. Structural mirror of the Reviewer's `ReviewResult`.
 */
export interface ReviewDecision {
  approved: boolean;
  /** Per-guardrail audit trail, in execution order, up to and including the first rejection. */
  results: GuardrailRunRecord[];
  /** The rejecting guardrail's action; absent when approved. */
  action?: "reject" | "reroute" | "ticket" | "block" | "abort";
  /** The id of the guardrail that rejected; absent when approved. */
  rejectedBy?: string;
  /** The rejecting guardrail's justification; absent when approved. */
  reason?: string;
}

/** What the heal targets — the test and the locator/action being changed. */
export interface HealTarget {
  /** Test id the heal targets (`${specFile} > ${title}`). */
  testId: string;
  /** Spec file basename, e.g. "settings.spec.ts". */
  specFile: string;
  /** The locator that failed / is being replaced. */
  originalLocator: string;
  /** The proposed replacement locator. */
  newLocator: string;
  /** The Playwright action at the failure site (e.g. "click", "fill", "expect"). */
  action: string;
}

/**
 * The complete, untrimmed payload the Publisher turns into a draft-PR artifact. Everything the
 * audit trail needs is here: the heal identity, what it targets, the classifier's reasoning, the
 * reviewer's decision, and the full provenance. The Publisher reads all of it and drops none of it.
 */
export interface PublishPayload {
  /** The `heals.heal_id` this PR carries; also the artifact filename stem. */
  healId: string;
  /** What the heal changes. */
  target: HealTarget;
  /** The classifier's bucket + confidence + evidence. */
  classifier: ClassifierReasoning;
  /** The Reviewer's composed verdict (approved + per-guardrail trail). */
  review: ReviewDecision;
  /** The full, untrimmed provenance (refinement C). */
  provenance: HealProvenance;
  /** Optional human-readable PR title; a default is derived from the target when omitted. */
  title?: string;
}
