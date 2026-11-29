/**
 * Guardrail 7 — append-only audit / provenance completeness.
 *
 * DB immutability is already guaranteed at the schema level: the `heals` table is append-only
 * (no UPDATE/DELETE on emitted rows). What the schema CANNOT guarantee is that the row we are about
 * to append carries the FULL provenance refinement C demands — once a heal is written, a trimmed
 * audit trail is frozen forever. So this guardrail closes the loop: before any PR is opened it
 * asserts that the provenance object on the context is immutable-by-contract AND complete, rejecting
 * the heal if any required refinement-C field has been trimmed/dropped along the
 * Healer -> Reviewer -> Publisher path.
 *
 * Pure + offline: it reads only `ctx.provenance` (injected plain data). No DB, no network — the
 * append-only DB guarantee is upstream; here we only verify the payload that will be appended.
 *
 * Boundary: imports nothing outward — only the shared guardrail types (which themselves import
 * `@shl/core` only). No other adapter is touched.
 */
import type { Guardrail, GuardrailContext, GuardrailResult, HealProvenance } from "./types.js";

/**
 * The refinement-C provenance contract, made executable. Every field the Healer must carry through
 * to the persisted `heals` row and the draft-PR artifact, with the predicate that decides whether
 * it has been "trimmed". `crossModel` is intentionally absent: it is the one optional field
 * (present only when a cross-check ran), so requiring it would reject every single-model heal.
 *
 * `present` returns false when the field is missing/blank in a way that would silently shrink the
 * audit trail:
 *  - string fields  : must be a non-empty, non-whitespace string.
 *  - `confidence`   : must be a real number in [0,1] (NaN / out-of-range == not a recorded score).
 *  - `priorHeals`   : must be an actual array. An EMPTY array is VALID — "no prior heals" is a real,
 *                     recorded answer; only a missing/null `priorHeals` means the evidence guardrail
 *                     5 acted on was never captured.
 */
const REQUIRED_FIELDS: ReadonlyArray<{
  key: keyof HealProvenance;
  present: (v: unknown) => boolean;
}> = [
  { key: "model", present: isNonBlankString },
  { key: "promptHash", present: isNonBlankString },
  { key: "traceId", present: isNonBlankString },
  { key: "reviewer", present: isNonBlankString },
  { key: "diff", present: isNonBlankString },
  { key: "confidence", present: isConfidence },
  { key: "priorHeals", present: Array.isArray },
];

function isNonBlankString(v: unknown): boolean {
  return typeof v === "string" && v.trim().length > 0;
}

function isConfidence(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

export const appendOnlyAuditGuardrail: Guardrail = {
  id: "append-only-audit",
  description:
    "Provenance is immutable + complete: every required refinement-C audit field is populated " +
    "before the heal is appended to the (append-only) heals table; reject if any was trimmed.",
  check(ctx: GuardrailContext): GuardrailResult {
    const prov = ctx.provenance as HealProvenance | undefined | null;

    if (prov == null || typeof prov !== "object") {
      return {
        ok: false,
        action: "reject",
        reason:
          "append-only-audit: provenance object missing — cannot append a heal with no audit trail.",
      };
    }

    const missing = REQUIRED_FIELDS.filter((f) => !f.present(prov[f.key])).map((f) => f.key);

    if (missing.length > 0) {
      return {
        ok: false,
        action: "reject",
        reason:
          `append-only-audit: provenance trimmed — missing/invalid required field(s): ` +
          `${missing.join(", ")}. The heals row is append-only, so an incomplete audit trail ` +
          `would be frozen permanently.`,
      };
    }

    return {
      ok: true,
      reason: "append-only-audit: provenance complete — all required refinement-C fields populated.",
    };
  },
};

export default appendOnlyAuditGuardrail;
