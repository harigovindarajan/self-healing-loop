/**
 * Guardrail 2 — diff-size cap (<= 20 changed lines).
 *
 * Single responsibility: reject any heal whose proposed patch adds/changes more than `maxLines`
 * source lines. A self-healing edit is meant to be a surgical locator/assertion swap; a large
 * diff is a red flag (the model rewrote logic, deleted a block, or "fixed" by gutting the test),
 * so we refuse to open a PR and hand it back as a `reject`.
 *
 * Pure & offline by construction: it reads ONLY the pre-parsed `addedLines` / `removedLines` on
 * the injected `ProposedDiff` (the context already parsed the unified diff for us, per the
 * contract), so the guardrail never parses raw diff text, touches the network, or reaches a DB.
 *
 * Counting rule — "real changed lines from the diff in context": every added source line and every
 * removed source line is one changed line (the `git diff --stat` additions+deletions metric). A
 * line that is modified surfaces in a unified diff as one `-` (old) and one `+` (new) line, i.e.
 * two changed lines, which is the honest cost of the edit. Context lines (unprefixed) and the
 * diff's own metadata (`@@`, `+++`, `---`, `diff --git`) are NOT in `addedLines`/`removedLines`
 * and so are correctly never counted.
 *
 * Boundary: @shl/reviewer is an adapter, so this file imports ONLY the shared guardrail contract
 * (which itself imports @shl/core only). No other adapter, no @shl/db, no network.
 *
 * Threshold is config, not a buried constant (refinement A): the cap is a parameter of the
 * factory with a documented default, so a caller can recalibrate by passing a value — never by
 * mutating module state.
 */
import type { Guardrail, GuardrailContext, GuardrailResult } from "./types.js";

/** Spec default: a heal may change at most this many source lines. */
export const DEFAULT_DIFF_LINE_CAP = 20 as const;

/**
 * Count the real changed lines in a context's proposed diff: added source lines + removed source
 * lines. Exported so the Reviewer (and tests) can reuse the exact same metric the guardrail gates
 * on, rather than re-deriving it.
 */
export function countChangedLines(ctx: GuardrailContext): number {
  const { addedLines, removedLines } = ctx.diff;
  return addedLines.length + removedLines.length;
}

/**
 * Build a diff-cap guardrail with an injected line cap (default {@link DEFAULT_DIFF_LINE_CAP}).
 * Passing a value recalibrates the cap without touching module state.
 */
export function makeDiffCapGuardrail(maxLines: number = DEFAULT_DIFF_LINE_CAP): Guardrail {
  return {
    id: "diff-cap",
    description: `Reject heals whose patch changes more than ${maxLines} source lines`,
    check(ctx: GuardrailContext): GuardrailResult {
      const changed = countChangedLines(ctx);
      if (changed > maxLines) {
        return {
          ok: false,
          action: "reject",
          reason:
            `Diff changes ${changed} lines (cap ${maxLines}): a self-heal must be a surgical ` +
            `edit, not a ${changed}-line rewrite — refusing to open a PR.`,
        };
      }
      return {
        ok: true,
        reason: `Diff changes ${changed} line(s), within the ${maxLines}-line cap.`,
      };
    },
  };
}

/**
 * The default Guardrail-implementing unit (cap = 20). The Reviewer composes this into its
 * `Guardrail[]`; a calibrated pipeline can instead push `makeDiffCapGuardrail(n)`.
 */
export const diffCapGuardrail: Guardrail = makeDiffCapGuardrail();
