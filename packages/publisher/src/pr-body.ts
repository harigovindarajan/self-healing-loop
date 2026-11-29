/**
 * PR-body BUILDER — assembles the FULL audit payload into a markdown body.
 *
 * Refinement C is the whole point of this module: every provenance field is rendered, none is
 * trimmed. The body carries the trace link, the classifier reasoning + confidence, the diff, the
 * prior heals, the model version, the prompt hash, and the reviewer decision (every guardrail it
 * ran). A reviewer reading only this markdown can reconstruct exactly why the heal exists and what
 * proved it safe — that is the audit contract.
 *
 * Pure & deterministic: `buildPrBody(payload)` is a function of its input only — no clock, no I/O,
 * no module state — so it is trivially unit-testable and produces a stable artifact.
 */
import type { PublishPayload, PriorHeal, GuardrailRunRecord } from "./types.js";

/** A markdown heading used as a stable anchor in tests and downstream tooling. */
export const PR_BODY_SECTIONS = [
  "## Summary",
  "## Classifier reasoning",
  "## Reviewer decision",
  "## Proposed diff",
  "## Prior heals",
  "## Provenance",
] as const;

/** Render a trace reference as a markdown link when it looks like a URL, else as inline code. */
function traceLink(traceId: string): string {
  const isUrl = /^https?:\/\//.test(traceId);
  return isUrl ? `[${traceId}](${traceId})` : `\`${traceId || "(none)"}\``;
}

/** A guardrail result line: id, pass/fail, action (if any), and its reason. */
function guardrailLine(record: GuardrailRunRecord): string {
  const { id, result } = record;
  const mark = result.ok ? "PASS" : "FAIL";
  const action = result.action ? ` → \`${result.action}\`` : "";
  const reason = result.reason ? ` — ${result.reason}` : "";
  return `- \`${id}\`: ${mark}${action}${reason}`;
}

/** A prior-heal row for the audit table. */
function priorHealRow(heal: PriorHeal): string {
  return `| \`${heal.healId}\` | \`${heal.originalLocator}\` → \`${heal.newLocator}\` | ${heal.outcome} | ${heal.createdAt} |`;
}

/**
 * Build the full markdown PR body from the complete audit payload.
 *
 * Every provenance field on `payload.provenance` and every part of the classifier reasoning and the
 * reviewer decision is rendered. If you add a field to {@link HealProvenance}, render it here too —
 * the audit trail is not allowed to silently drop it (refinement C).
 */
export function buildPrBody(payload: PublishPayload): string {
  const { healId, target, classifier, review, provenance } = payload;

  const verdict = review.approved
    ? "APPROVED — every guardrail passed."
    : `REJECTED by \`${review.rejectedBy ?? "(unknown)"}\`` +
      (review.action ? ` → \`${review.action}\`` : "") +
      (review.reason ? ` — ${review.reason}` : "");

  const guardrailLines = review.results.length
    ? review.results.map(guardrailLine).join("\n")
    : "_(no guardrails ran)_";

  const priorHealsBlock = provenance.priorHeals.length
    ? [
        "| heal_id | locator change | outcome | created_at |",
        "| --- | --- | --- | --- |",
        ...provenance.priorHeals.map(priorHealRow),
      ].join("\n")
    : "_(none — first heal for this test)_";

  // Provenance lines, assembled as a block so the optional cross-model line can be omitted without
  // leaving a dangling blank line in the rendered markdown.
  const provenanceLines = [
    `- **Model version:** \`${provenance.model}\``,
    ...(provenance.crossModel
      ? [`- **Cross-check model:** \`${provenance.crossModel}\``]
      : []),
    `- **Prompt hash:** \`${provenance.promptHash || "(none — heuristic path)"}\``,
    `- **Classifier confidence:** ${provenance.confidence}`,
    `- **Trace id:** ${traceLink(provenance.traceId)}`,
    `- **Reviewer:** \`${provenance.reviewer}\``,
  ].join("\n");

  // NOTE: the order of these sections matches PR_BODY_SECTIONS so tooling/tests can anchor on them.
  // Blank strings here are intentional spacing and are preserved verbatim in the join below.
  return [
    `# SHADOW heal — \`${target.testId}\``,
    "",
    "> Auto-generated DRAFT pull request. This heal was produced and reviewed by the self-healing",
    "> loop in SHADOW mode and must be human-reviewed before merge. Never auto-merged.",
    "",
    PR_BODY_SECTIONS[0],
    "",
    `- **Heal id:** \`${healId}\``,
    `- **Test:** \`${target.testId}\``,
    `- **Spec file:** \`${target.specFile}\``,
    `- **Action:** \`${target.action}\``,
    `- **Locator:** \`${target.originalLocator}\` → \`${target.newLocator}\``,
    `- **Trace:** ${traceLink(provenance.traceId)}`,
    "",
    PR_BODY_SECTIONS[1],
    "",
    `- **Bucket:** \`${classifier.bucket}\``,
    `- **Confidence:** ${classifier.confidence}`,
    `- **Source:** \`${classifier.source ?? "(unspecified)"}\``,
    `- **Rule:** \`${classifier.evidence.rule}\``,
    `- **Evidence hits:** ${
      classifier.evidence.hits.length
        ? classifier.evidence.hits.map((h) => `\`${h}\``).join(", ")
        : "_(none)_"
    }`,
    "",
    PR_BODY_SECTIONS[2],
    "",
    `**Decision:** ${verdict}`,
    "",
    "Guardrails (in execution order):",
    "",
    guardrailLines,
    "",
    PR_BODY_SECTIONS[3],
    "",
    "```diff",
    provenance.diff.length ? provenance.diff : "(empty diff)",
    "```",
    "",
    PR_BODY_SECTIONS[4],
    "",
    priorHealsBlock,
    "",
    PR_BODY_SECTIONS[5],
    "",
    provenanceLines,
    "",
  ].join("\n");
}

/** A short, deterministic PR title derived from the heal target when none is supplied. */
export function defaultPrTitle(payload: PublishPayload): string {
  return (
    payload.title ??
    `[self-heal] ${payload.classifier.bucket}: ${payload.target.testId}`
  );
}
