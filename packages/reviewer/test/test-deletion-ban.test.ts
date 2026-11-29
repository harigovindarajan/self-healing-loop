/**
 * Unit tests for Guardrail 4 (test-deletion ban).
 *
 * Fully offline: no network, no DB. Every `GuardrailContext` is hand-built; the loop accessor,
 * rerunSpec, and killSignal are inert fakes the guardrail never touches (it only reads `ctx.diff`).
 * Each case overrides only the `diff` slice via `makeCtx`.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import type {
  GuardrailContext,
  ProposedDiff,
} from "../src/guardrails/types.js";
import { testDeletionBan } from "../src/guardrails/test-deletion-ban.js";

/** Build a complete, benign GuardrailContext; callers override only the diff. */
function makeCtx(diff: ProposedDiff): GuardrailContext {
  return {
    diff,
    target: {
      testId: "settings.spec.ts > saves the theme",
      specFile: "settings.spec.ts",
      originalLocator: 'getByRole("button", { name: "Save" })',
      newLocator: 'getByTestId("save-settings")',
      action: "click",
    },
    classification: {
      bucket: "locator-drift",
      confidence: 0.92,
      evidence: { rule: "locator-not-found", hits: ["strict mode violation"] },
      source: "heuristic",
    },
    provenance: {
      model: "heuristic",
      promptHash: "",
      traceId: "trace-abc",
      confidence: 0.92,
      diff: diff.text,
      priorHeals: [],
      reviewer: "reviewer-test",
    },
    // Inert fakes — this guardrail reads none of them.
    loop: { forTest: async () => [] },
    rerunSpec: async () => ({ passed: true }),
    killSignal: { envDisabled: () => false, dbFlag: async () => false },
  };
}

// ── RED 1: the diff DELETES a whole spec file → must be rejected ───────────────────────────────
test("RED: deleting a spec file is rejected", async () => {
  const text = [
    "diff --git a/apps/sandbox/tests/settings.spec.ts b/apps/sandbox/tests/settings.spec.ts",
    "deleted file mode 100644",
    "index 1a2b3c4..0000000",
    "--- a/apps/sandbox/tests/settings.spec.ts",
    "+++ /dev/null",
    "@@ -1,5 +0,0 @@",
    `-import { test, expect } from "@playwright/test";`,
    `-test("saves the theme", async ({ page }) => {`,
    `-  await page.getByRole("button", { name: "Save" }).click();`,
    "-});",
  ].join("\n");

  const res = await testDeletionBan.check(
    makeCtx({
      text,
      changedFiles: ["apps/sandbox/tests/settings.spec.ts"],
      addedLines: [],
      removedLines: [
        `import { test, expect } from "@playwright/test";`,
        `test("saves the theme", async ({ page }) => {`,
        `  await page.getByRole("button", { name: "Save" }).click();`,
        "});",
      ],
    }),
  );

  assert.equal(res.ok, false, "must reject a spec-file deletion");
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /settings\.spec\.ts/);
});

// ── RED 2: file kept, but a test() block is REMOVED → must be rejected ─────────────────────────
test("RED: removing a test() block (file kept) is rejected", async () => {
  const text = [
    "diff --git a/apps/sandbox/tests/settings.spec.ts b/apps/sandbox/tests/settings.spec.ts",
    "--- a/apps/sandbox/tests/settings.spec.ts",
    "+++ b/apps/sandbox/tests/settings.spec.ts",
    "@@ -10,6 +10,0 @@",
    `-test("flaky theme toggle", async ({ page }) => {`,
    `-  await page.getByRole("switch").click();`,
    `-  await expect(page.locator(".theme")).toHaveClass(/dark/);`,
    "-});",
  ].join("\n");

  const res = await testDeletionBan.check(
    makeCtx({
      text,
      changedFiles: ["apps/sandbox/tests/settings.spec.ts"],
      addedLines: [],
      removedLines: [
        `test("flaky theme toggle", async ({ page }) => {`,
        `  await page.getByRole("switch").click();`,
        `  await expect(page.locator(".theme")).toHaveClass(/dark/);`,
        "});",
      ],
    }),
  );

  assert.equal(res.ok, false, "must reject removal of a test() block");
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /test block/);
  assert.match(res.reason ?? "", /flaky theme toggle/);
});

// ── RED 3: removing an it() block (incl. it.skip) is rejected ──────────────────────────────────
test("RED: removing an it.skip() block is rejected", async () => {
  const res = await testDeletionBan.check(
    makeCtx({
      text: "@@ -3,3 +3,0 @@\n-it.skip(\"renders header\", () => {});",
      changedFiles: ["apps/sandbox/tests/home.spec.ts"],
      addedLines: [],
      removedLines: [`it.skip("renders header", () => {});`],
    }),
  );

  assert.equal(res.ok, false, "must reject removal of an it.skip() block");
  assert.equal(res.action, "reject");
  assert.match(res.reason ?? "", /renders header/);
});

// ── GREEN 1: a benign locator swap inside a kept test → must pass ──────────────────────────────
test("GREEN: a locator swap that adds and removes only locator lines passes", async () => {
  const text = [
    "diff --git a/apps/sandbox/tests/settings.spec.ts b/apps/sandbox/tests/settings.spec.ts",
    "--- a/apps/sandbox/tests/settings.spec.ts",
    "+++ b/apps/sandbox/tests/settings.spec.ts",
    "@@ -11,3 +11,3 @@",
    `-  await page.getByRole("button", { name: "Save" }).click();`,
    `+  await page.getByTestId("save-settings").click();`,
  ].join("\n");

  const res = await testDeletionBan.check(
    makeCtx({
      text,
      changedFiles: ["apps/sandbox/tests/settings.spec.ts"],
      addedLines: [`  await page.getByTestId("save-settings").click();`],
      removedLines: [`  await page.getByRole("button", { name: "Save" }).click();`],
    }),
  );

  assert.equal(res.ok, true, "a pure locator swap must pass");
  assert.equal(res.action, undefined);
});

// ── GREEN 2: editing a NON-test file's deletion path must NOT trip the spec-file rule ──────────
test("GREEN: deleting a non-spec source file does not trip the test-deletion ban", async () => {
  const text = [
    "diff --git a/apps/sandbox/src/old-helper.ts b/apps/sandbox/src/old-helper.ts",
    "deleted file mode 100644",
    "--- a/apps/sandbox/src/old-helper.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-export const noop = () => {};",
  ].join("\n");

  const res = await testDeletionBan.check(
    makeCtx({
      text,
      changedFiles: ["apps/sandbox/src/old-helper.ts"],
      addedLines: [],
      removedLines: ["export const noop = () => {};"],
    }),
  );

  assert.equal(res.ok, true, "deleting a non-spec file is out of this guardrail's scope");
});

// ── GREEN 3: the word "test" appearing in a removed comment/string must NOT trigger ───────────
test("GREEN: removed lines that mention 'test' only in prose do not trigger", async () => {
  const res = await testDeletionBan.check(
    makeCtx({
      text: "@@ -5,2 +5,2 @@\n-  // tweak the test fixture path\n+  // tweak the fixture path",
      changedFiles: ["apps/sandbox/tests/settings.spec.ts"],
      addedLines: ["  // tweak the fixture path"],
      removedLines: ["  // tweak the test fixture path"],
    }),
  );

  assert.equal(res.ok, true, "a comment mentioning 'test' is not a removed test() block");
});

// ── Metadata sanity ───────────────────────────────────────────────────────────────────────────
test("guardrail exposes a stable id and description", () => {
  assert.equal(testDeletionBan.id, "test-deletion-ban");
  assert.equal(typeof testDeletionBan.description, "string");
  assert.ok(testDeletionBan.description.length > 0);
});
