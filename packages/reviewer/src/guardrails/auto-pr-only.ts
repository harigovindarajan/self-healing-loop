/**
 * Guardrail 1 — auto-PR-only.
 *
 * Single responsibility: a heal may ONLY ever produce a DRAFT pull request / artifact. It may
 * never auto-merge, never flip a PR to ready-for-review, and never enable any auto-merge
 * automation. This is the hard invariant that keeps a human in the merge loop — the agent
 * proposes, a human disposes.
 *
 * The proposed change arrives entirely on the INJECTED `GuardrailContext.diff` (refinement: every
 * guardrail is a pure function of its context — no live network, no live DB, no module state). The
 * only place a heal's *publish intent* can manifest within the fixed contract is the patch the
 * Healer produced, so `check()` inspects that patch: if any added line carries a non-draft publish
 * directive (e.g. `gh pr merge --auto`, `enableAutoMerge`, `draft: false`, `--ready`,
 * `auto_merge`), or the patch touches CI/workflow automation that could wire up auto-merge, the
 * heal is rejected with `action: "block"` so the Reviewer stops it before any PR is opened.
 *
 * Boundary: @shl/reviewer is an adapter, so this file imports the shared contract from
 * ./types.js (which itself imports @shl/core ONLY). No other adapter is imported.
 */
import type { Guardrail, GuardrailContext, GuardrailResult } from "./types.js";

/**
 * Substrings that, when added by a heal's diff, mean the heal is trying to escape draft status.
 * Matched case-insensitively against added lines with surrounding whitespace collapsed, so
 * spacing/quoting variations (`draft: false`, `draft:false`, `"draft": false`) all trip.
 */
const NON_DRAFT_DIRECTIVES: { needle: string; label: string }[] = [
  { needle: "gh pr merge", label: "gh pr merge (auto-merge)" },
  { needle: "--auto", label: "auto-merge flag (--auto)" },
  { needle: "--merge", label: "merge flag (--merge)" },
  { needle: "--squash", label: "squash-merge flag (--squash)" },
  { needle: "--rebase", label: "rebase-merge flag (--rebase)" },
  { needle: "enableautomerge", label: "enableAutoMerge mutation" },
  { needle: "auto_merge", label: "auto_merge field" },
  { needle: "automerge:", label: "autoMerge: directive" },
  { needle: "merge_method", label: "merge_method field" },
  { needle: "pull-request: write", label: "elevated pull-request:write automation" },
  { needle: "gh pr ready", label: "gh pr ready (ready-for-review flip)" },
  { needle: "--ready", label: "ready-for-review flag (--ready)" },
  { needle: "ready_for_review", label: "ready_for_review event/flip" },
  { needle: "markpullrequestreadyforreview", label: "markPullRequestReadyForReview mutation" },
  { needle: "draft: false", label: "draft: false (un-draft)" },
  { needle: "draft:false", label: "draft: false (un-draft)" },
  { needle: '"draft": false', label: "draft: false (un-draft)" },
  { needle: "isdraft: false", label: "isDraft: false (un-draft)" },
];

/** Path fragments whose presence in a changed file means the heal touches merge automation. */
const FORBIDDEN_PATH_FRAGMENTS: { needle: string; label: string }[] = [
  { needle: ".github/workflows/", label: "GitHub Actions workflow" },
  { needle: ".github/auto-merge", label: "auto-merge automation config" },
  { needle: "mergify", label: "Mergify auto-merge config" },
  { needle: "renovate", label: "Renovate automerge config" },
];

/** Collapse runs of whitespace and lower-case, so directive matching ignores spacing/quoting. */
function normalize(line: string): string {
  return line.replace(/\s+/g, " ").trim().toLowerCase();
}

export const autoPrOnly: Guardrail = {
  id: "auto-pr-only",
  description:
    "A heal may only ever produce a DRAFT PR/artifact — never auto-merge, never flip to ready-for-review.",

  check(ctx: GuardrailContext): GuardrailResult {
    // 1) Any changed file that is merge/CI automation: a draft-only heal never touches these.
    for (const file of ctx.diff.changedFiles) {
      const f = file.toLowerCase();
      for (const { needle, label } of FORBIDDEN_PATH_FRAGMENTS) {
        if (f.includes(needle)) {
          return {
            ok: false,
            action: "block",
            reason: `auto-PR-only: heal touches ${label} (${file}); a heal may only open a DRAFT PR, not modify merge automation.`,
          };
        }
      }
    }

    // 2) Any ADDED line carrying a non-draft publish directive (auto-merge / un-draft / ready).
    for (const raw of ctx.diff.addedLines) {
      const line = normalize(raw);
      for (const { needle, label } of NON_DRAFT_DIRECTIVES) {
        if (line.includes(needle)) {
          return {
            ok: false,
            action: "block",
            reason: `auto-PR-only: heal diff adds a non-draft publish directive — ${label}; the heal may only ever produce a DRAFT PR.`,
          };
        }
      }
    }

    // 3) Benign heal: no merge automation, no non-draft directive — draft PR is allowed.
    return {
      ok: true,
      reason: "auto-PR-only: heal produces a draft PR only; no auto-merge or ready-for-review directive found.",
    };
  },
};
