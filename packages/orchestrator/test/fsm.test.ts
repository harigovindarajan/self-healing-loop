/**
 * Orchestrator FSM — fully offline. No live OpenRouter call, no running Postgres, no real network.
 * Every adapter is an injected fake (see ./helpers); the router is the REAL pure `route`. Each test
 * asserts BOTH the terminal state and the path taken (the state trail), plus the path NOT taken
 * (which adapters were never called) where that is the point.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "@shl/publisher";
import { runLoop } from "../src/index.js";
import {
  makeBundle,
  makeClassification,
  makeAcceptedHeal,
  makeApprovedReview,
  makeConfig,
  makeDeps,
  persistenceOf,
  type CallLog,
} from "./helpers.js";

test("happy locator-drift path reaches DONE and writes a draft-PR artifact", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const dir = await mkdtemp(join(tmpdir(), "shl-orch-"));
  try {
    // Use the REAL publisher against a temp dir so we prove the draft-PR artifact actually lands.
    const deps = makeDeps({ log, realPublish: (payload) => publish(payload, { baseDir: dir }) });
    const result = await runLoop(makeBundle(), deps, makeConfig());

    assert.equal(result.state, "DONE");
    assert.deepEqual(result.trail, [
      "INGESTED",
      "CLASSIFYING",
      "ROUTED",
      "HEALING",
      "REVIEWING",
      "PUBLISHING",
      "PERSISTED",
      "DONE",
    ]);

    // The draft-PR artifact exists on disk and carries the full provenance (refinement C).
    const artifactPath = join(dir, "test-results", "pull-requests", "heal_abc123def4567890.md");
    const body = await readFile(artifactPath, "utf8");
    assert.match(body, /## Provenance/);
    assert.match(body, /anthropic\/claude-opus-4-8/); // model_version carried through.
    assert.match(body, /trace-7f3a/); // trace_id carried through.

    // Both rows persisted via the append-only loop role.
    const p = persistenceOf(deps);
    assert.equal(p.classifications.length, 1);
    assert.equal(p.heals.length, 1);
    assert.equal(p.heals[0]?.outcome, "pending");
    assert.equal(p.heals[0]?.modelVersion, "anthropic/claude-opus-4-8");
    assert.equal(p.heals[0]?.traceId, "trace-7f3a");

    // Every spine adapter ran exactly once. (publish here is the REAL publisher, not the fake
    // counter — its success is proven by the on-disk artifact assertions above.)
    assert.equal(log.classified, 1);
    assert.equal(log.healed, 1);
    assert.equal(log.reviewed, 1);
    assert.equal(result.publishResult?.pr, null, "shadow mode opens no PR");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real-regression routes to BLOCKED and NEVER heals", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const deps = makeDeps({
    log,
    classification: makeClassification({
      bucket: "real-regression",
      confidence: 0.9,
      evidence: { rule: "real-regression:assertion", hits: ["expected 200, got 500"] },
    }),
  });

  const result = await runLoop(makeBundle(), deps, makeConfig());

  assert.equal(result.state, "BLOCKED");
  assert.deepEqual(result.trail, ["INGESTED", "CLASSIFYING", "ROUTED", "BLOCKED"]);
  // The Healer / Reviewer / Publisher were never reached — a real regression is never healed.
  assert.equal(log.healed, 0);
  assert.equal(log.reviewed, 0);
  assert.equal(log.published, 0);
  // The classification was still persisted; no heal row was written.
  const p = persistenceOf(deps);
  assert.equal(p.classifications.length, 1);
  assert.equal(p.heals.length, 0);
});

test("heal-masks-a-bug is rejected by the reviewer and re-routed to BLOCKED", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  // The Healer produced an accepted-looking patch, but the reviewer's guardrail 6 catches that it
  // masks a real bug and rejects with `reroute` → the orchestrator sends the case to BLOCKED.
  const deps = makeDeps({
    log,
    heal: makeAcceptedHeal(),
    review: {
      approved: false,
      rejectedBy: "heal-masks-a-bug",
      action: "reroute",
      reason: "patched spec still passes against the CLEAN app → masks a regression",
      results: [
        { id: "kill-switch", result: { ok: true } },
        { id: "append-only-audit", result: { ok: true } },
        {
          id: "heal-masks-a-bug",
          result: { ok: false, action: "reroute", reason: "masks a regression" },
        },
      ],
    },
  });

  const result = await runLoop(makeBundle(), deps, makeConfig());

  assert.equal(result.state, "BLOCKED");
  assert.deepEqual(result.trail, [
    "INGESTED",
    "CLASSIFYING",
    "ROUTED",
    "HEALING",
    "REVIEWING",
    "BLOCKED",
  ]);
  assert.match(result.reason, /heal-masks-a-bug/);
  // It was healed + reviewed, but NEVER published (a masking heal must not open a PR).
  assert.equal(log.healed, 1);
  assert.equal(log.reviewed, 1);
  assert.equal(log.published, 0);
  assert.equal(persistenceOf(deps).heals.length, 0);
});

test("PLAYWRIGHT_AGENTS_DISABLE mid-run aborts quickly to ABORTED_KILLED", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  // The env flag flips ON only AFTER classification — so the run gets past CLASSIFYING and is then
  // killed at the TOP of the next transition (before ROUTED's work runs).
  let envDisabled = false;
  const deps = makeDeps({
    log,
    classification: makeClassification(),
    killSwitch: { envDisabled: () => envDisabled, dbFlag: async () => false },
  });
  // Trip the switch the moment the classifier returns.
  const realClassify = deps.classify;
  deps.classify = async (bundle, d) => {
    const c = await realClassify(bundle, d);
    envDisabled = true;
    return c;
  };

  const result = await runLoop(makeBundle(), deps, makeConfig());

  assert.equal(result.state, "ABORTED_KILLED");
  // It classified, then the very next transition's top-of-loop kill check aborted it.
  assert.deepEqual(result.trail, ["INGESTED", "CLASSIFYING", "ROUTED", "ABORTED_KILLED"]);
  assert.match(result.reason, /kill switch/i);
  // The kill happened before HEALING — no heal/review/publish, no model spend past classify.
  assert.equal(log.healed, 0);
  assert.equal(log.reviewed, 0);
  assert.equal(log.published, 0);
});

test("kill switch tripped from the very start aborts before CLASSIFYING", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const deps = makeDeps({
    log,
    killSwitch: { envDisabled: () => true, dbFlag: async () => false },
  });

  const result = await runLoop(makeBundle(), deps, makeConfig());

  assert.equal(result.state, "ABORTED_KILLED");
  assert.deepEqual(result.trail, ["INGESTED", "ABORTED_KILLED"]);
  // NOTHING ran — not even the classifier (no token spend, no DB write).
  assert.deepEqual(log, { classified: 0, healed: 0, reviewed: 0, published: 0 });
  assert.equal(persistenceOf(deps).classifications.length, 0);
});

test("injected DB kill flag also trips ABORTED_KILLED (no env flag needed)", async () => {
  const deps = makeDeps({
    killSwitch: { envDisabled: () => false, dbFlag: async () => true },
  });
  const result = await runLoop(makeBundle(), deps, makeConfig());
  assert.equal(result.state, "ABORTED_KILLED");
  assert.deepEqual(result.trail, ["INGESTED", "ABORTED_KILLED"]);
});

test("token-budget exhaustion before classify escalates to HUMAN_ESCALATED with NO model call", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const deps = makeDeps({ log });
  // A ceiling so low the classify-step estimate (≥512) cannot fit — the orchestrator must escalate
  // INSTEAD of spending, and must NOT call the classifier.
  const result = await runLoop(makeBundle(), deps, makeConfig({ tokenBudget: 10 }));

  assert.equal(result.state, "HUMAN_ESCALATED");
  assert.deepEqual(result.trail, ["INGESTED", "CLASSIFYING", "HUMAN_ESCALATED"]);
  assert.match(result.reason, /token budget exhausted before classify/);
  assert.equal(log.classified, 0, "no model call once the budget cannot cover the step");
  assert.equal(result.tokensRemaining, 10, "budget untouched — we escalated before spending");
});

test("token-budget exhaustion before HEAL escalates to HUMAN_ESCALATED (classify happened, heal did not)", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const deps = makeDeps({ log });
  // A budget that covers exactly the classify step (which debits ~512 + bundle/4) but not a second
  // heal step. Use a fixed-cost meter so the arithmetic is exact and the intent is obvious.
  const fixed = { estimate: (step: "classify" | "heal") => (step === "classify" ? 600 : 600) };
  const result = await runLoop(
    makeBundle(),
    deps,
    makeConfig({ tokenBudget: 700, tokenMeter: fixed }),
  );

  assert.equal(result.state, "HUMAN_ESCALATED");
  assert.deepEqual(result.trail, [
    "INGESTED",
    "CLASSIFYING",
    "ROUTED",
    "HEALING",
    "HUMAN_ESCALATED",
  ]);
  assert.match(result.reason, /token budget exhausted before heal/);
  assert.equal(log.classified, 1, "the classify step ran (budget covered it)");
  assert.equal(log.healed, 0, "but the heal step never spent — budget exhausted, no model call");
  assert.equal(result.tokensRemaining, 100, "only the classify cost (600) was debited from 700");
});

test("classifier escalation (route=human) short-circuits to HUMAN_ESCALATED before routing", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const deps = makeDeps({
    log,
    classification: makeClassification({ confidence: 0.5, route: "human", source: "cross-check" }),
  });
  const result = await runLoop(makeBundle(), deps, makeConfig());

  assert.equal(result.state, "HUMAN_ESCALATED");
  assert.deepEqual(result.trail, ["INGESTED", "CLASSIFYING", "HUMAN_ESCALATED"]);
  assert.equal(log.healed, 0);
  // The classification is still persisted even though we escalated.
  assert.equal(persistenceOf(deps).classifications.length, 1);
});

test("low-confidence locator-drift is quarantined (Router downgrade), never healed", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  // confidence below the router's humanFloor (0.6): the Router downgrades `heal` → `quarantine`.
  const deps = makeDeps({
    log,
    classification: makeClassification({ confidence: 0.45 }),
  });
  const result = await runLoop(makeBundle(), deps, makeConfig());

  assert.equal(result.state, "QUARANTINED");
  assert.deepEqual(result.trail, ["INGESTED", "CLASSIFYING", "ROUTED", "QUARANTINED"]);
  assert.equal(result.routeDecision?.needsHuman, true);
  assert.equal(log.healed, 0);
});

test("environment bucket is ticketed (human owner), never healed", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const deps = makeDeps({
    log,
    classification: makeClassification({
      bucket: "environment",
      confidence: 0.88,
      evidence: { rule: "environment:resource", hits: ["ECONNREFUSED"] },
    }),
  });
  const result = await runLoop(makeBundle(), deps, makeConfig());

  assert.equal(result.state, "TICKETED");
  assert.deepEqual(result.trail, ["INGESTED", "CLASSIFYING", "ROUTED", "TICKETED"]);
  assert.equal(log.healed, 0);
});

test("a heal that produces no acceptable patch escalates to HUMAN_ESCALATED", async () => {
  const log: CallLog = { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const deps = makeDeps({
    log,
    heal: makeAcceptedHeal({
      accepted: false,
      masksBug: false,
      healOutcome: { attempted: true, greenedAfterHeal: false, note: "no within-cap green patch" },
    }),
  });
  const result = await runLoop(makeBundle(), deps, makeConfig());

  assert.equal(result.state, "HUMAN_ESCALATED");
  assert.deepEqual(result.trail, [
    "INGESTED",
    "CLASSIFYING",
    "ROUTED",
    "HEALING",
    "HUMAN_ESCALATED",
  ]);
  assert.equal(log.reviewed, 0, "no patch → nothing to review");
  assert.equal(log.published, 0);
});

test("full provenance survives classify → heal → publish into the persisted heals row", async () => {
  const deps = makeDeps({
    heal: makeAcceptedHeal({
      provenance: {
        model: "anthropic/claude-opus-4-8",
        promptHash: "sha256:feedface",
        crossModel: "openai/gpt-5.4-mini",
        traceId: "https://traces.example/abc",
        confidence: 0.93,
        diff: "--- a\n+++ b\n",
        priorHeals: [],
        reviewer: "orch-run-2026-05-30",
      },
    }),
    review: makeApprovedReview(),
  });

  const result = await runLoop(makeBundle(), deps, makeConfig());
  assert.equal(result.state, "DONE");

  const row = persistenceOf(deps).heals[0];
  assert.ok(row);
  // Every audit field reached the row UNTRIMMED (refinement C).
  assert.equal(row.modelVersion, "anthropic/claude-opus-4-8");
  assert.equal(row.promptHash, "sha256:feedface");
  assert.equal(row.traceId, "https://traces.example/abc");
  assert.equal(row.classifierConfidence, 0.93);
});
