/**
 * Tests for Guardrail 3 — the ts-morph assertion-strength linter.
 *
 * Offline by construction: ts-morph parses in-memory snippets, and EVERY injected capability on
 * the GuardrailContext (loop accessor, rerunSpec, killSignal) is a fake here — no network, no DB,
 * no real filesystem. We exercise one RED context per weakening the spec calls out plus a GREEN
 * benign POM-only edit that must pass.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertionLinter } from "../src/guardrails/assertion-linter.js";
import type {
  GuardrailContext,
  ProposedDiff,
} from "../src/guardrails/types.js";

/**
 * Build a full GuardrailContext around a ProposedDiff, faking every injected capability so the
 * guardrail runs fully offline. Only `diff` varies per test; the rest is inert scaffolding.
 */
function makeCtx(diff: ProposedDiff): GuardrailContext {
  return {
    diff,
    target: {
      testId: "settings.spec.ts > saves the theme",
      specFile: "settings.spec.ts",
      originalLocator: 'getByText("Saved")',
      newLocator: 'getByRole("status")',
      action: "expect",
    },
    classification: {
      bucket: "locator-drift",
      confidence: 0.91,
      evidence: { rule: "stale-locator", hits: ["getByText"] },
      source: "llm",
    },
    provenance: {
      model: "gemini-3-flash-preview",
      promptHash: "deadbeef",
      traceId: "trace-1",
      confidence: 0.91,
      diff: diff.text,
      priorHeals: [],
      reviewer: "reviewer-test",
    },
    // Fakes — never invoked by this guardrail, present only to satisfy the contract offline.
    loop: { forTest: async () => [] },
    rerunSpec: async () => ({ passed: true }),
    killSignal: { envDisabled: () => false, dbFlag: async () => false },
  };
}

/** Convenience: a ProposedDiff from explicit before/after source lines on a test file. */
function diffOf(opts: {
  file?: string;
  removed?: string[];
  added?: string[];
}): ProposedDiff {
  const file = opts.file ?? "tests/settings.spec.ts";
  const removed = opts.removed ?? [];
  const added = opts.added ?? [];
  const text = [
    `--- a/${file}`,
    `+++ b/${file}`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join("\n");
  return { text, changedFiles: [file], addedLines: added, removedLines: removed };
}

// ─── RED 1: matcher downgrade toBe -> toContain ──────────────────────────────────────────────
test("RED: rejects toBe -> toContain matcher downgrade", async () => {
  const ctx = makeCtx(
    diffOf({
      removed: ['  expect(label).toBe("Settings saved");'],
      added: ['  expect(label).toContain("Settings");'],
    }),
  );
  const res = await assertionLinter.check(ctx);
  assert.equal(res.ok, false, "a strong->weak matcher swap must be rejected");
  assert.equal(res.action, "block");
  assert.match(res.reason ?? "", /weaken/i);
});

// ─── RED 2: exact string -> regex ────────────────────────────────────────────────────────────
test("RED: rejects exact string assertion replaced by a regex", async () => {
  const ctx = makeCtx(
    diffOf({
      removed: ['  await expect(banner).toHaveText("Saved");'],
      added: ["  await expect(banner).toHaveText(/Saved/);"],
    }),
  );
  const res = await assertionLinter.check(ctx);
  assert.equal(res.ok, false, "exact->regex weakening must be rejected");
  assert.equal(res.action, "block");
  assert.match(res.reason ?? "", /regex/i);
});

// ─── RED 3: timeout inflation ────────────────────────────────────────────────────────────────
test("RED: rejects timeout inflation in an assertion option bag", async () => {
  const ctx = makeCtx(
    diffOf({
      removed: ['  await expect(spinner).toBeHidden({ timeout: 5000 });'],
      added: ['  await expect(spinner).toBeHidden({ timeout: 30000 });'],
    }),
  );
  const res = await assertionLinter.check(ctx);
  assert.equal(res.ok, false, "growing a timeout to paper over slowness must be rejected");
  assert.equal(res.action, "block");
  assert.match(res.reason ?? "", /timeout/i);
});

// ─── RED 4: a removed expect() call ──────────────────────────────────────────────────────────
test("RED: rejects a heal that deletes an expect() call", async () => {
  const ctx = makeCtx(
    diffOf({
      removed: [
        '  expect(title).toHaveText("Account");',
        '  expect(rows).toHaveCount(3);',
      ],
      added: ['  expect(title).toHaveText("Account");'],
    }),
  );
  const res = await assertionLinter.check(ctx);
  assert.equal(res.ok, false, "dropping an assertion must be rejected");
  assert.equal(res.action, "block");
  assert.match(res.reason ?? "", /removed|count/i);
});

// ─── GREEN: benign POM-only locator edit ─────────────────────────────────────────────────────
test("GREEN: passes a benign POM-only locator edit (no assertions touched)", async () => {
  const ctx = makeCtx(
    diffOf({
      file: "tests/pages/settings.po.ts",
      removed: ['  readonly saveButton = this.page.getByText("Save");'],
      added: ['  readonly saveButton = this.page.getByRole("button", { name: "Save" });'],
    }),
  );
  const res = await assertionLinter.check(ctx);
  assert.equal(res.ok, true, "a POM-only locator change weakens no assertion and must pass");
  assert.equal(res.action, undefined);
});

// ─── GREEN: a legitimate STRENGTHENING in a spec file must also pass ──────────────────────────
test("GREEN: passes when a heal strengthens an assertion (regex -> exact) in a spec", async () => {
  const ctx = makeCtx(
    diffOf({
      removed: ["  await expect(banner).toHaveText(/Saved/);"],
      added: ['  await expect(banner).toHaveText("Saved");'],
    }),
  );
  const res = await assertionLinter.check(ctx);
  assert.equal(res.ok, true, "tightening an assertion is not a weakening");
});
