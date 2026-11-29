/**
 * Tests for Guardrail 2 — the <=20-line diff cap.
 *
 * Fully offline: every side-effecting capability on the GuardrailContext (`loop`, `rerunSpec`,
 * `killSignal`) is a no-op fake, so there is no network and no DB. The diff cap reads only the
 * pre-parsed `addedLines`/`removedLines`, which we hand-build per case.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  diffCapGuardrail,
  makeDiffCapGuardrail,
  countChangedLines,
  DEFAULT_DIFF_LINE_CAP,
} from "../src/guardrails/diff-cap.js";
import type { GuardrailContext } from "../src/guardrails/types.js";

/**
 * Build a complete, typecheck-valid GuardrailContext from just the diff's changed lines. Every
 * non-diff capability is an injected fake that throws/returns inert values, proving the diff-cap
 * guardrail never touches them (and keeping the test fully offline).
 */
function makeCtx(addedLines: string[], removedLines: string[]): GuardrailContext {
  const text =
    addedLines.map((l) => `+${l}`).join("\n") +
    (removedLines.length ? "\n" + removedLines.map((l) => `-${l}`).join("\n") : "");
  return {
    diff: {
      text,
      changedFiles: ["apps/sandbox/tests/settings.spec.ts"],
      addedLines,
      removedLines,
    },
    target: {
      testId: "settings.spec.ts > updates the theme",
      specFile: "settings.spec.ts",
      originalLocator: 'getByRole("button", { name: "Save" })',
      newLocator: 'getByTestId("save-settings")',
      action: "click",
    },
    classification: {
      bucket: "locator-drift",
      confidence: 0.91,
      evidence: { rule: "strict-mode-violation", hits: ["resolved to 0 elements"] },
      source: "heuristic",
    },
    provenance: {
      model: "heuristic",
      promptHash: "",
      traceId: "trace-abc",
      confidence: 0.91,
      diff: text,
      priorHeals: [],
      reviewer: "test-run",
    },
    // Injected fakes — the diff-cap guardrail must NOT call any of these.
    loop: {
      forTest() {
        throw new Error("diff-cap must not query prior heals");
      },
    },
    rerunSpec() {
      throw new Error("diff-cap must not rerun specs");
    },
    killSignal: {
      envDisabled() {
        throw new Error("diff-cap must not read the kill switch");
      },
      dbFlag() {
        throw new Error("diff-cap must not read the kill switch");
      },
    },
  };
}

/** Make an array of `n` distinct source lines. */
const lines = (n: number, tag: string): string[] =>
  Array.from({ length: n }, (_, i) => `  await page.click("#${tag}-${i}");`);

test("identity & default cap", () => {
  assert.equal(diffCapGuardrail.id, "diff-cap");
  assert.equal(DEFAULT_DIFF_LINE_CAP, 20);
});

test("GREEN: a benign 1-line locator swap passes", async () => {
  // A surgical heal: one line removed, one line added = 2 changed lines, well under the cap.
  const ctx = makeCtx(
    ['  await page.getByTestId("save-settings").click();'],
    ['  await page.getByRole("button", { name: "Save" }).click();'],
  );
  const res = await diffCapGuardrail.check(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.action, undefined);
  assert.equal(countChangedLines(ctx), 2);
});

test("GREEN: exactly 20 changed lines is allowed (boundary, inclusive)", async () => {
  // 20 added + 0 removed = 20, the cap itself must NOT be rejected ("more than 20").
  const ctx = makeCtx(lines(20, "add"), []);
  const res = await diffCapGuardrail.check(ctx);
  assert.equal(res.ok, true);
  assert.equal(countChangedLines(ctx), 20);
});

test("RED: a 21-line rewrite is rejected with action 'reject'", async () => {
  // 21 changed lines (e.g. 11 added + 10 removed) trips the cap and must be actioned, not opened.
  const ctx = makeCtx(lines(11, "add"), lines(10, "del"));
  assert.equal(countChangedLines(ctx), 21);
  const res = await diffCapGuardrail.check(ctx);
  assert.equal(res.ok, false);
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /21 lines/);
  assert.match(res.reason ?? "", /cap 20/);
});

test("RED: a large all-additions diff is rejected", async () => {
  const ctx = makeCtx(lines(40, "add"), []);
  const res = await diffCapGuardrail.check(ctx);
  assert.equal(res.ok, false);
  assert.equal(res.action, "reject");
});

test("calibration: passing a value recalibrates the cap without mutating module state", async () => {
  // Same 21-line diff that the default rejects...
  const ctx = makeCtx(lines(11, "add"), lines(10, "del"));

  // ...passes under a relaxed cap of 30...
  const relaxed = makeDiffCapGuardrail(30);
  assert.equal((await relaxed.check(ctx)).ok, true);

  // ...and is rejected under a stricter cap of 5.
  const strict = makeDiffCapGuardrail(5);
  const strictRes = await strict.check(ctx);
  assert.equal(strictRes.ok, false);
  assert.equal(strictRes.action, "reject");

  // The shared default guardrail is unaffected by the factory calls above (no module-level state).
  assert.equal((await diffCapGuardrail.check(ctx)).ok, false);
});
