import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyStage2, type Stage2Deps } from "../src/classify2.js";
import { type AgentClient, type AgentClassificationResult } from "../src/agent.js";
import { makeBundle } from "./helpers/bundles.js";

function fakeAgent(
  responses: Record<string, AgentClassificationResult | Error>,
  calls: Array<FailureBundle> = [],
): AgentClient {
  return {
    async classify(bundle) {
      calls.push(bundle);
      const resp = responses[bundle.error.message] ?? responses["*"];
      if (resp instanceof Error) throw resp;
      return resp ?? {
        verdict: { bucket: "locator-drift", confidence: 0.9, evidence: { rule: "fake", hits: ["default"] } },
        model: "test/model",
        sessionId: "sess-test",
      };
    },
    available() { return true; },
    close() {},
  };
}

import type { FailureBundle } from "@shl/core";

const DEFAULT_RESULT: AgentClassificationResult = {
  verdict: { bucket: "locator-drift", confidence: 0.9, evidence: { rule: "fake", hits: ["default"] } },
  model: "test/model",
  sessionId: "sess-test",
};

test("heuristic short-circuit (>=0.85) never calls the agent", async () => {
  const calls: Array<unknown> = [];
  const agent = fakeAgent({}, calls);
  const bundle = makeBundle({ rerunPassed: true });
  const res = await classifyStage2(bundle, { agent });

  assert.equal(res.source, "heuristic");
  assert.equal(res.bucket, "timing-flake");
  assert.equal(res.provenance.model, "heuristic");
  assert.equal(calls.length, 0);
});

test("no agent wired falls back to heuristic", async () => {
  const res = await classifyStage2(makeBundle(), {});

  assert.equal(res.source, "heuristic");
  assert.equal(res.bucket, "locator-drift");
});

test("confident agent classification (>=0.85) is trusted", async () => {
  const agent = fakeAgent({
    "*": { ...DEFAULT_RESULT, verdict: { bucket: "real-regression", confidence: 0.9, evidence: { rule: "agent", hits: ["regression detected"] } } },
  });
  const res = await classifyStage2(makeBundle(), { agent });

  assert.equal(res.source, "agent");
  assert.equal(res.bucket, "real-regression");
  assert.equal(res.confidence, 0.9);
  assert.equal(res.provenance.model, "test/model");
  assert.equal(res.provenance.sessionId, "sess-test");
});

test("low-confidence agent classification (<0.6) routes to human", async () => {
  const agent = fakeAgent({
    "*": { ...DEFAULT_RESULT, verdict: { bucket: "real-regression", confidence: 0.5, evidence: { rule: "agent", hits: [] } } },
  });
  const res = await classifyStage2(makeBundle(), { agent });

  assert.equal(res.source, "agent");
  assert.equal(res.route, "human");
});

test("agent transport error falls back to heuristic", async () => {
  const agent = fakeAgent({ "*": new Error("connection refused") });
  const res = await classifyStage2(makeBundle(), { agent });

  assert.equal(res.source, "heuristic");
  assert.equal(res.bucket, "locator-drift");
});

test("malformed bundle (missing error.message) does not crash the pipeline", async () => {
  const agent = fakeAgent({ "*": DEFAULT_RESULT });
  const bundle = makeBundle({ error: {} as never });
  const res = await classifyStage2(bundle, { agent });

  assert.ok(res.bucket, "expected a resolved classification, not a throw");
});

test("provenance records the agent's model and sessionId", async () => {
  const agent = fakeAgent({ "*": DEFAULT_RESULT });
  const res = await classifyStage2(makeBundle(), { agent });

  assert.equal(res.provenance.model, "test/model");
  assert.equal(res.provenance.sessionId, "sess-test");
});

test("agent evidence is carried through", async () => {
  const agent = fakeAgent({
    "*": { ...DEFAULT_RESULT, verdict: { bucket: "data", confidence: 0.87, evidence: { rule: "data-crash", hits: ["Cannot read properties of undefined"] } } },
  });
  const res = await classifyStage2(makeBundle(), { agent });

  assert.equal(res.bucket, "data");
  assert.equal(res.evidence.rule, "data-crash");
  assert.deepEqual(res.evidence.hits, ["Cannot read properties of undefined"]);
});
