// OFFLINE unit tests for @shl/publisher.
//
// Hard offline contract (project rule): NO live GitHub/Octokit call, NO network, NO running
// Postgres. The GitHub seam is the injected no-op adapter, and publish() writes into a per-test
// temp dir, so nothing here touches a socket or the real repo tree.
//
// Two properties are proven:
//   (1) the PR-body BUILDER renders EVERY provenance field, untrimmed (refinement C);
//   (2) publish() writes the artifact to test-results/pull-requests/<heal_id>.md under the given
//       base dir, with byte-identical content to the builder, and opens no PR by default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPrBody,
  publish,
  artifactPathFor,
  noopGithubPublisher,
  octokitGithubPublisher,
  type PublishPayload,
  type DraftPrRequest,
} from "../src/index.js";

// ── a FULL payload: every provenance field populated ──────────────────────────
function fullPayload(): PublishPayload {
  return {
    healId: "11111111-2222-3333-4444-555555555555",
    target: {
      testId: "settings.spec.ts > updates the test config",
      specFile: "settings.spec.ts",
      originalLocator: '[data-ui-element="testConfig"]',
      newLocator: '[data-ui-element="testConfig-v2"]',
      action: "click",
    },
    classifier: {
      bucket: "locator-drift",
      confidence: 0.93,
      source: "cross-check",
      evidence: {
        rule: "locator-not-found-after-rerun-pass",
        hits: ["TimeoutError: locator.click", "rerunPassed=false"],
      },
    },
    review: {
      approved: true,
      results: [
        { id: "kill-switch", result: { ok: true, reason: "agents enabled" } },
        { id: "append-only-audit", result: { ok: true } },
        { id: "auto-pr-only", result: { ok: true, reason: "draft only" } },
        { id: "diff-cap", result: { ok: true, reason: "6 changed lines ≤ 20" } },
        { id: "heal-masks-a-bug", result: { ok: true, reason: "clean-app rerun stayed red" } },
      ],
    },
    provenance: {
      model: "anthropic/claude-opus-4-8@2026-04",
      promptHash: "sha256:abc123def456",
      crossModel: "google/gemini-3-flash-preview",
      traceId: "https://trace.example.com/t/abc123",
      confidence: 0.93,
      diff:
        "--- a/apps/sandbox/tests/poms/SettingsPage.ts\n" +
        "+++ b/apps/sandbox/tests/poms/SettingsPage.ts\n" +
        "@@\n" +
        "-    this.bar = page.locator('[data-ui-element=\"testConfig\"]');\n" +
        "+    this.bar = page.locator('[data-ui-element=\"testConfig-v2\"]');",
      priorHeals: [
        {
          healId: "00000000-0000-0000-0000-000000000001",
          testId: "settings.spec.ts > updates the test config",
          originalLocator: "#old",
          newLocator: "#older",
          outcome: "reverted",
          createdAt: "2026-04-01T10:00:00.000Z",
        },
      ],
      reviewer: "shl-reviewer@run-2026-05-30",
    },
  };
}

// Assert a string contains every provenance / audit field from the payload.
function assertContainsAllProvenance(body: string, payload: PublishPayload): void {
  const p = payload.provenance;
  const mustContain = [
    payload.healId,
    payload.target.testId,
    payload.target.specFile,
    payload.target.action,
    payload.target.originalLocator,
    payload.target.newLocator,
    // classifier reasoning + confidence
    payload.classifier.bucket,
    String(payload.classifier.confidence),
    payload.classifier.source!,
    payload.classifier.evidence.rule,
    ...payload.classifier.evidence.hits,
    // reviewer decision: every guardrail id + its reason
    ...payload.review.results.map((r) => r.id),
    ...payload.review.results.flatMap((r) => (r.result.reason ? [r.result.reason] : [])),
    // full provenance: model, prompt hash, cross model, trace, confidence, diff, prior heals, reviewer
    p.model,
    p.promptHash,
    p.crossModel!,
    p.traceId,
    String(p.confidence),
    "--- a/apps/sandbox/tests/poms/SettingsPage.ts", // a diff line
    'testConfig-v2', // the healed locator inside the diff
    ...p.priorHeals.map((h) => h.healId),
    ...p.priorHeals.map((h) => h.outcome),
    p.reviewer,
  ];
  for (const needle of mustContain) {
    assert.ok(
      body.includes(needle),
      `PR body is missing provenance field: ${JSON.stringify(needle)}`,
    );
  }
}

test("buildPrBody renders every provenance field, untrimmed", () => {
  const payload = fullPayload();
  const body = buildPrBody(payload);
  assertContainsAllProvenance(body, payload);

  // The body is a fenced diff and a draft-only notice.
  assert.ok(body.includes("```diff"), "diff is rendered in a fenced block");
  assert.ok(/draft/i.test(body), "body states it is a draft PR");
  // The reviewer verdict surfaces approval.
  assert.ok(/APPROVED/.test(body), "approved verdict is rendered");
});

test("buildPrBody renders a rejection verdict with the rejecting guardrail", () => {
  const payload = fullPayload();
  payload.review = {
    approved: false,
    rejectedBy: "diff-cap",
    action: "reject",
    reason: "diff exceeds 20 lines",
    results: [
      { id: "kill-switch", result: { ok: true } },
      { id: "diff-cap", result: { ok: false, action: "reject", reason: "diff exceeds 20 lines" } },
    ],
  };
  const body = buildPrBody(payload);
  assert.ok(body.includes("REJECTED"), "rejection verdict is rendered");
  assert.ok(body.includes("diff-cap"), "rejecting guardrail id is named");
  assert.ok(body.includes("diff exceeds 20 lines"), "rejection reason is rendered");
});

test("buildPrBody handles the heuristic path (no cross-model, empty prompt hash, no prior heals)", () => {
  const payload = fullPayload();
  payload.provenance.crossModel = undefined;
  payload.provenance.promptHash = "";
  payload.provenance.model = "heuristic";
  payload.provenance.priorHeals = [];
  const body = buildPrBody(payload);
  assert.ok(body.includes("heuristic"), "heuristic model is rendered");
  assert.ok(!body.includes("Cross-check model"), "no cross-model line when absent");
  assert.ok(body.includes("(none — heuristic path)"), "empty prompt hash is shown explicitly");
  assert.ok(body.includes("first heal for this test"), "empty prior heals shown explicitly");
});

test("publish writes the artifact to test-results/pull-requests/<heal_id>.md and opens no PR by default", async () => {
  const payload = fullPayload();
  const baseDir = await mkdtemp(join(tmpdir(), "shl-publisher-"));

  const result = await publish(payload, { baseDir });

  const expected = join(
    baseDir,
    "test-results",
    "pull-requests",
    `${payload.healId}.md`,
  );
  assert.equal(result.path, expected, "artifact path matches the documented layout");
  assert.equal(result.path, artifactPathFor(payload.healId, baseDir));
  assert.equal(result.pr, null, "no PR opened by default (SHADOW/offline)");

  // The file exists and contains the full provenance, byte-identical to the builder.
  const onDisk = await readFile(result.path, "utf8");
  assert.equal(onDisk, buildPrBody(payload), "artifact content matches buildPrBody output");
  assertContainsAllProvenance(onDisk, payload);
  const st = await stat(result.path);
  assert.ok(st.isFile(), "artifact is a regular file");
});

test("publish opens a DRAFT PR via the injected seam when openPr is set, never flipping draft", async () => {
  const payload = fullPayload();
  const baseDir = await mkdtemp(join(tmpdir(), "shl-publisher-"));

  let captured: (DraftPrRequest & { draft?: unknown }) | undefined;
  const fakeCreatePull = async (args: DraftPrRequest & { draft: true }) => {
    captured = args;
    return { data: { number: 42, html_url: "https://github.com/x/y/pull/42" } };
  };
  const github = octokitGithubPublisher(fakeCreatePull);

  const result = await publish(payload, {
    baseDir,
    github,
    openPr: true,
    owner: "x",
    repo: "y",
    head: "heal/abc",
    base: "main",
  });

  assert.equal(result.pr?.number, 42);
  assert.equal(result.pr?.draft, true, "result is a draft");
  assert.equal(captured?.draft, true, "octokit was called with draft: true");
  assert.equal(captured?.base, "main");
  assert.equal(captured?.head, "heal/abc");
  // The body handed to GitHub is the same full-provenance body.
  assert.equal(captured?.body, buildPrBody(payload));
});

test("the noop GitHub seam opens no PR and always reports draft", async () => {
  const r = await noopGithubPublisher.openDraftPr({
    owner: "x",
    repo: "y",
    head: "h",
    base: "main",
    title: "t",
    body: "b",
  });
  assert.equal(r.number, null, "no-op opens no real PR");
  assert.equal(r.draft, true, "still reports draft");
});

test("the octokit seam is a stub that throws when no client is wired", async () => {
  const seam = octokitGithubPublisher(); // no createPull
  await assert.rejects(
    () =>
      seam.openDraftPr({
        owner: "x",
        repo: "y",
        head: "h",
        base: "main",
        title: "t",
        body: "b",
      }),
    /stub/i,
    "unwired octokit adapter rejects rather than silently no-opping",
  );
});

test("publish({ openPr: true }) without owner/repo/head throws before touching GitHub", async () => {
  const payload = fullPayload();
  const baseDir = await mkdtemp(join(tmpdir(), "shl-publisher-"));
  await assert.rejects(
    () => publish(payload, { baseDir, openPr: true }),
    /owner, repo and head/,
  );
});
