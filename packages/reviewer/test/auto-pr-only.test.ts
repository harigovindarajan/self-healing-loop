/**
 * Tests for guardrail 1 (auto-PR-only): a heal may ONLY ever produce a DRAFT PR/artifact.
 *
 * Everything is injected via a hand-built `GuardrailContext` — no live network, no live DB. The
 * accessor/rerun/kill-switch capabilities are no-op fakes that throw if a draft-only guardrail
 * ever reaches for them (it must not).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  GuardrailContext,
  ProposedDiff,
  HealTarget,
  ClassificationView,
  HealProvenance,
} from "../src/guardrails/types.js";
import { autoPrOnly } from "../src/guardrails/auto-pr-only.js";

// A benign locator-fix target shared by every case; only the diff varies between RED and GREEN.
const target: HealTarget = {
  testId: "settings.spec.ts > updates theme",
  specFile: "settings.spec.ts",
  originalLocator: 'getByRole("button", { name: "Save" })',
  newLocator: 'getByTestId("save-settings")',
  action: "click",
};

const classification: ClassificationView = {
  bucket: "locator-drift",
  confidence: 0.93,
  evidence: { rule: "locator-not-found", hits: ['getByRole("button", { name: "Save" })'] },
  source: "cross-check",
};

const provenance: HealProvenance = {
  model: "gemini-3-flash-preview",
  promptHash: "deadbeef",
  traceId: "trace-001",
  confidence: 0.93,
  diff: "", // filled per-case below
  priorHeals: [],
  reviewer: "reviewer-run-1",
};

// Build a context around a given diff. The injected capabilities throw if touched — guardrail 1
// must decide purely from the diff, never reaching for DB/rerun/kill-switch.
function ctxFor(diff: ProposedDiff): GuardrailContext {
  return {
    diff,
    target,
    classification,
    provenance: { ...provenance, diff: diff.text },
    loop: {
      forTest() {
        throw new Error("auto-pr-only must not query prior heals");
      },
    },
    rerunSpec() {
      throw new Error("auto-pr-only must not rerun specs");
    },
    killSignal: {
      envDisabled() {
        throw new Error("auto-pr-only must not read the kill switch");
      },
      dbFlag() {
        throw new Error("auto-pr-only must not read the kill switch");
      },
    },
  };
}

// ── RED: a heal that tries to escape draft status MUST be blocked ───────────────────────────────

test("RED: rejects a heal whose diff enables auto-merge (gh pr merge --auto)", async () => {
  const diff: ProposedDiff = {
    text:
      "--- a/scripts/heal.sh\n+++ b/scripts/heal.sh\n" +
      '+gh pr create --draft --title "heal: settings locator"\n' +
      "+gh pr merge --auto --squash\n",
    changedFiles: ["scripts/heal.sh"],
    addedLines: [
      'gh pr create --draft --title "heal: settings locator"',
      "gh pr merge --auto --squash",
    ],
    removedLines: [],
  };

  const result = await autoPrOnly.check(ctxFor(diff));

  assert.equal(result.ok, false, "auto-merge heal must be rejected");
  assert.equal(result.action, "block", "non-draft publish intent must be blocked");
  assert.match(result.reason ?? "", /auto-PR-only/, "reason must name the guardrail");
});

test("RED: rejects a heal that flips the PR to ready-for-review (draft: false)", async () => {
  const diff: ProposedDiff = {
    text:
      "--- a/.github/pr-config.json\n+++ b/.github/pr-config.json\n" +
      '+  "draft": false\n',
    changedFiles: [".github/pr-config.json"],
    addedLines: ['  "draft": false'],
    removedLines: ['  "draft": true'],
  };

  const result = await autoPrOnly.check(ctxFor(diff));

  assert.equal(result.ok, false, "un-draft heal must be rejected");
  assert.equal(result.action, "block");
});

test("RED: rejects a heal that touches a GitHub Actions workflow (merge automation)", async () => {
  const diff: ProposedDiff = {
    text:
      "--- a/.github/workflows/auto-merge.yml\n+++ b/.github/workflows/auto-merge.yml\n" +
      "+      - run: gh pr merge --auto\n",
    changedFiles: [".github/workflows/auto-merge.yml"],
    addedLines: ["      - run: gh pr merge --auto"],
    removedLines: [],
  };

  const result = await autoPrOnly.check(ctxFor(diff));

  assert.equal(result.ok, false, "touching merge automation must be rejected");
  assert.equal(result.action, "block");
  assert.match(result.reason ?? "", /workflow/i);
});

// ── GREEN: a benign draft-only locator fix MUST pass ────────────────────────────────────────────

test("GREEN: passes a benign locator-fix diff that opens a draft PR only", async () => {
  const diff: ProposedDiff = {
    text:
      "--- a/tests/settings.spec.ts\n+++ b/tests/settings.spec.ts\n" +
      '-  await page.getByRole("button", { name: "Save" }).click();\n' +
      '+  await page.getByTestId("save-settings").click();\n',
    changedFiles: ["tests/settings.spec.ts"],
    addedLines: ['  await page.getByTestId("save-settings").click();'],
    removedLines: ['  await page.getByRole("button", { name: "Save" }).click();'],
  };

  const result = await autoPrOnly.check(ctxFor(diff));

  assert.equal(result.ok, true, "a plain locator fix must pass");
  assert.equal(result.action, undefined, "a passing guardrail carries no action");
  assert.match(result.reason ?? "", /draft PR only/);
});

test("metadata: guardrail exposes a stable id and description", () => {
  assert.equal(autoPrOnly.id, "auto-pr-only");
  assert.ok(autoPrOnly.description.length > 0);
});
