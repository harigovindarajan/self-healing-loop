/**
 * Guardrail 7 (append-only audit) — RED + GREEN, fully offline.
 *
 * Everything is injected via a hand-built GuardrailContext: no live DB, no network. The loop
 * accessor / rerun / kill-switch are inert stubs (this guardrail never touches them) so we exercise
 * provenance completeness in isolation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendOnlyAuditGuardrail } from "../src/guardrails/append-only-audit.js";
import type {
  GuardrailContext,
  HealProvenance,
  PriorHeal,
} from "../src/guardrails/types.js";

/** A complete, refinement-C provenance object — the GREEN baseline. */
function fullProvenance(over: Partial<HealProvenance> = {}): HealProvenance {
  const priorHeals: PriorHeal[] = [
    {
      healId: "heal-001",
      testId: "settings.spec.ts > toggles dark mode",
      originalLocator: "getByRole('button', { name: 'theme' })",
      newLocator: "getByTestId('theme-toggle')",
      outcome: "merged",
      createdAt: "2026-05-29T10:00:00.000Z",
    },
  ];
  return {
    model: "google/gemini-3-flash-preview",
    promptHash: "sha256:abc123def456",
    crossModel: "openai/gpt-5.4-mini",
    traceId: "trace-7f3a",
    confidence: 0.91,
    diff: "--- a/settings.spec.ts\n+++ b/settings.spec.ts\n@@\n-old\n+new\n",
    priorHeals,
    reviewer: "reviewer-run-2026-05-30",
    ...over,
  };
}

/** Wraps a provenance into a full GuardrailContext; all other inputs are inert injected stubs. */
function makeCtx(provenance: HealProvenance | unknown): GuardrailContext {
  return {
    diff: {
      text: "--- a/settings.spec.ts\n+++ b/settings.spec.ts\n",
      changedFiles: ["settings.spec.ts"],
      addedLines: ["await page.getByTestId('theme-toggle').click();"],
      removedLines: ["await page.getByRole('button', { name: 'theme' }).click();"],
    },
    target: {
      testId: "settings.spec.ts > toggles dark mode",
      specFile: "settings.spec.ts",
      originalLocator: "getByRole('button', { name: 'theme' })",
      newLocator: "getByTestId('theme-toggle')",
      action: "click",
    },
    classification: {
      bucket: "locator-drift" as GuardrailContext["classification"]["bucket"],
      confidence: 0.91,
      evidence: { rule: "locator-not-found", hits: ["getByRole('button', { name: 'theme' })"] },
      source: "cross-check",
    },
    // The unit under test: cast through unknown so RED cases can inject malformed provenance.
    provenance: provenance as HealProvenance,
    loop: { forTest: async () => [] },
    rerunSpec: async () => ({ passed: true }),
    killSignal: { envDisabled: () => false, dbFlag: async () => false },
  };
}

test("guardrail metadata is stable and identifies as append-only-audit", () => {
  assert.equal(appendOnlyAuditGuardrail.id, "append-only-audit");
  assert.equal(typeof appendOnlyAuditGuardrail.description, "string");
  assert.ok(appendOnlyAuditGuardrail.description.length > 0);
});

// ---------------------------------------------------------------------------
// GREEN: a complete, untrimmed provenance must pass.
// ---------------------------------------------------------------------------
test("GREEN: complete provenance passes (ok:true, no action)", async () => {
  const res = await appendOnlyAuditGuardrail.check(makeCtx(fullProvenance()));
  assert.equal(res.ok, true);
  assert.equal(res.action, undefined);
  assert.match(res.reason ?? "", /complete/i);
});

test("GREEN: crossModel is optional — single-model heal still passes", async () => {
  const prov = fullProvenance();
  delete prov.crossModel;
  const res = await appendOnlyAuditGuardrail.check(makeCtx(prov));
  assert.equal(res.ok, true);
});

test("GREEN: empty priorHeals array is a valid recorded answer (no prior heals)", async () => {
  const res = await appendOnlyAuditGuardrail.check(makeCtx(fullProvenance({ priorHeals: [] })));
  assert.equal(res.ok, true);
});

test("GREEN: confidence at the bounds 0 and 1 is accepted", async () => {
  assert.equal((await appendOnlyAuditGuardrail.check(makeCtx(fullProvenance({ confidence: 0 })))).ok, true);
  assert.equal((await appendOnlyAuditGuardrail.check(makeCtx(fullProvenance({ confidence: 1 })))).ok, true);
});

// ---------------------------------------------------------------------------
// RED: a trimmed / malformed provenance must be rejected with action "reject".
// ---------------------------------------------------------------------------
test("RED: trimmed provenance (missing traceId) is rejected with action 'reject'", async () => {
  const prov = fullProvenance();
  delete (prov as Partial<HealProvenance>).traceId;
  const res = await appendOnlyAuditGuardrail.check(makeCtx(prov));
  assert.equal(res.ok, false);
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /traceId/);
  assert.match(res.reason ?? "", /trimmed/i);
});

test("RED: a wholly missing provenance object is rejected", async () => {
  const res = await appendOnlyAuditGuardrail.check(makeCtx(undefined));
  assert.equal(res.ok, false);
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /missing/i);
});

test("RED: blank/whitespace string fields count as trimmed", async () => {
  for (const field of ["model", "promptHash", "traceId", "reviewer", "diff"] as const) {
    const res = await appendOnlyAuditGuardrail.check(makeCtx(fullProvenance({ [field]: "   " } as Partial<HealProvenance>)));
    assert.equal(res.ok, false, `expected blank ${field} to be rejected`);
    assert.equal(res.action, "reject");
    assert.match(res.reason ?? "", new RegExp(field));
  }
});

test("RED: confidence that is NaN / out-of-range is rejected", async () => {
  for (const bad of [NaN, -0.1, 1.1, Infinity]) {
    const res = await appendOnlyAuditGuardrail.check(makeCtx(fullProvenance({ confidence: bad })));
    assert.equal(res.ok, false, `expected confidence=${bad} to be rejected`);
    assert.equal(res.action, "reject");
    assert.match(res.reason ?? "", /confidence/);
  }
});

test("RED: priorHeals not an array (null) is rejected — evidence trail not captured", async () => {
  const res = await appendOnlyAuditGuardrail.check(
    makeCtx(fullProvenance({ priorHeals: null as unknown as PriorHeal[] })),
  );
  assert.equal(res.ok, false);
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /priorHeals/);
});

test("RED: multiple trimmed fields are all named in the reason", async () => {
  const prov = fullProvenance();
  delete (prov as Partial<HealProvenance>).model;
  delete (prov as Partial<HealProvenance>).reviewer;
  const res = await appendOnlyAuditGuardrail.check(makeCtx(prov));
  assert.equal(res.ok, false);
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /model/);
  assert.match(res.reason ?? "", /reviewer/);
});
