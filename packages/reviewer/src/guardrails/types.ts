/**
 * Guardrail contract — the shared interface every one of the 8 guardrails implements.
 *
 * Written BEFORE any concrete guardrail (refinement B): the Reviewer COMPOSES an array of
 * Guardrails, it does not give birth to them. Each guardrail is a pure, single-responsibility
 * unit whose `check` is a function of its injected `GuardrailContext` — no module-level state,
 * no live network, no live DB. Everything a guardrail could need (the proposed diff, the target,
 * the classification, the full provenance, and the few side-effecting capabilities) arrives as
 * INJECTED data or callbacks on the context, so every guardrail is offline-testable with fakes.
 *
 * Boundary note: @shl/reviewer is an adapter, so it may import @shl/core ONLY (no other adapter —
 * the dependency-cruiser `no-adapter-to-adapter` rule forbids importing @shl/classifier directly).
 * We therefore take `Bucket` from @shl/core and declare the slice of the classifier's
 * `Stage2Classification` we depend on STRUCTURALLY as `ClassificationView`. The Reviewer / its
 * caller (the orchestrator, which MAY see both adapters) passes a real `Stage2Classification`,
 * which structurally satisfies `ClassificationView` with no coupling here.
 */
import type { Bucket } from "@shl/core";

/**
 * What a guardrail may decide. `ok:false` MUST carry an `action`; `ok:true` ignores it.
 *  - reject  : drop this heal, do not open a PR (e.g. diff touches a forbidden path).
 *  - reroute : send the case elsewhere (e.g. to a human / a different bucket's handler).
 *  - ticket  : file a tracking ticket instead of healing (environment / data class).
 *  - block   : block the PR / mark the failure as a real regression to stop the merge.
 *  - abort   : hard stop the whole agent run (kill-switch tripped — guardrail 8).
 */
export interface GuardrailResult {
  ok: boolean;
  /** Human-readable justification; surfaced in the audit trail and the draft-PR artifact. */
  reason?: string;
  /** Required when `ok` is false — what the Reviewer should do with the rejected heal. */
  action?: "reject" | "reroute" | "ticket" | "block" | "abort";
}

/**
 * The structural slice of a Stage-2 classification a guardrail relies on. Matches the relevant
 * fields of @shl/classifier's `Stage2Classification` WITHOUT importing it (boundary rule), so a
 * real `Stage2Classification` is assignable here with zero coupling.
 */
export interface ClassificationView {
  bucket: Bucket;
  confidence: number;
  /** Why this bucket — the rule that fired and the evidence it keyed on. */
  evidence: { rule: string; hits: string[] };
  /** Which layer produced the verdict: "heuristic" | "llm" | "cross-check". */
  source?: string;
  /** Set when the case was escalated to a human (low confidence or model conflict). */
  route?: string;
}

/**
 * A previously-persisted `heals` row, as guardrail 5 (repeated-fix detection) needs it. Mirrors
 * the columns of the `heals` table indexed by `idx_heals_test_outcome (test_id, outcome, ...)`.
 * Plain data so it can be hand-built in tests — no @shl/db / pg coupling.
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
 * Injected, fakeable accessor over the loop role's `heals` history. Stands in for the @shl/db
 * `loopClient()` Pool so guardrail 5 can be unit-tested with an in-memory array and the reviewer
 * never imports @shl/db / pg into pure guardrail code.
 */
export interface PriorHealsAccessor {
  /** Prior heals for a test, newest first; `limit` caps the window the guardrail inspects. */
  forTest(testId: string, limit?: number): Promise<PriorHeal[]>;
}

/** Arguments for the rerun callback consumed by guardrail 6 (proof-by-rerun). */
export interface RerunSpecArgs {
  /** The test the heal targets (`${specFile} > ${title}`). */
  testId: string;
  /** Spec file to run (basename, e.g. "settings.spec.ts"). */
  specFile: string;
  /** The patch/diff to apply before rerunning, so the rerun exercises the proposed fix. */
  diff: string;
}

/** Outcome of a guardrail-driven rerun: whether the patched spec passed in isolation. */
export interface RerunResult {
  passed: boolean;
}

/**
 * FULL provenance carried end-to-end (refinement C — no YAGNI on audit). Built by the Healer and
 * passed UNTRIMMED through Reviewer -> Publisher -> the persisted `heals` row and the draft-PR
 * artifact. Extends the classifier's `{model, promptHash, crossModel?}` audit triple with the
 * heal-time fields the heals table and the PR write-up need.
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
  /** The proposed unified diff / patch text — the same text guardrails inspect. */
  diff: string;
  /** Prior heals for this test at decision time — the evidence guardrail 5 acted on. */
  priorHeals: PriorHeal[];
  /** Identifier of the reviewer (agent id / pipeline run) that composed the guardrails. */
  reviewer: string;
}

/**
 * The proposed change under review: the raw patch plus a parsed, injected view of it so guardrails
 * never have to parse a diff themselves (keeping them pure and trivially testable).
 */
export interface ProposedDiff {
  /** Unified-diff / patch text exactly as the Healer produced it. */
  text: string;
  /** Repo-relative paths the patch touches. */
  changedFiles: string[];
  /** Added source lines (without the leading "+"). */
  addedLines: string[];
  /** Removed source lines (without the leading "-"). */
  removedLines: string[];
}

/** The heal's target: the test and the locator/action being changed. */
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
 * Injected kill-switch inputs for guardrail 8. The guardrail reads the env flag
 * `PLAYWRIGHT_AGENTS_DISABLE` and an injected DB-backed flag getter; either being set trips an
 * `abort`. `dbFlag` is injected so the guardrail is testable without a live DB.
 */
export interface KillSwitch {
  /** Reads `process.env.PLAYWRIGHT_AGENTS_DISABLE` (truthy => kill). */
  envDisabled(): boolean;
  /** Injected DB-flag getter (e.g. a `patterns`/config row); resolves to true when disabled. */
  dbFlag(): Promise<boolean>;
}

/**
 * Everything a guardrail needs to make its decision — ALL injected so guardrails stay pure and
 * offline-testable. No guardrail reaches outside this context for data, DB, or network.
 */
export interface GuardrailContext {
  /** The proposed diff/patch: raw text + changed files + added/removed lines. */
  diff: ProposedDiff;
  /** What the heal targets: test id, locator, and action. */
  target: HealTarget;
  /** Stage-2 classification (structural) + its confidence (also on `.confidence`). */
  classification: ClassificationView;
  /** Full, untrimmed provenance carried through the pipeline (refinement C). */
  provenance: HealProvenance;
  /** Fakeable accessor over prior `heals` rows (guardrail 5). */
  loop: PriorHealsAccessor;
  /** Reruns the patched spec in isolation and reports pass/fail (guardrail 6). */
  rerunSpec(args: RerunSpecArgs): Promise<RerunResult>;
  /** Kill-switch inputs: env flag + injected DB-flag getter (guardrail 8). */
  killSignal: KillSwitch;
}

/**
 * The contract every guardrail implements. `check` is a pure function of `ctx` (may be sync or
 * async). The Reviewer composes `Guardrail[]`; it does not construct guardrails internally.
 */
export interface Guardrail {
  /** Stable, unique id (e.g. "forbidden-path", "repeated-fix", "kill-switch"). */
  id: string;
  /** One-line description of what this guardrail enforces. */
  description: string;
  check(ctx: GuardrailContext): Promise<GuardrailResult> | GuardrailResult;
}
