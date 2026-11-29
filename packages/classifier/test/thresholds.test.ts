import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyStage2,
  DEFAULT_THRESHOLDS,
  type Thresholds,
} from "../src/classify2.js";
import type { AgentClient, AgentClassificationResult } from "../src/agent.js";
import { makeBundle } from "./helpers/bundles.js";

function fakeAgent(bucket: string, confidence: number): AgentClient {
  return {
    async classify(): Promise<AgentClassificationResult> {
      return {
        model: "fake/model",
        sessionId: "sess-thresh",
        verdict: {
          bucket: bucket as AgentClassificationResult["verdict"]["bucket"],
          confidence,
          evidence: { rule: "fake", hits: [bucket] },
        },
      };
    },
    available: () => true,
    close: () => {},
  };
}

test("DEFAULT_THRESHOLDS reproduces today's numbers", () => {
  assert.deepEqual(DEFAULT_THRESHOLDS, {
    heuristicFloor: 0.85,
    humanFloor: 0.6,
    autoFloor: 0.85,
  });
});

test("custom heuristicFloor changes the short-circuit decision", async () => {
  const agent = fakeAgent("real-regression", 0.9);
  const lowFloor: Thresholds = { ...DEFAULT_THRESHOLDS, heuristicFloor: 0.6 };

  const withDefaults = await classifyStage2(makeBundle(), { agent });
  assert.equal(withDefaults.source, "agent");
  assert.equal(withDefaults.bucket, "real-regression");

  const custom = await classifyStage2(makeBundle(), { agent, thresholds: lowFloor });
  assert.equal(custom.source, "heuristic");
  assert.equal(custom.bucket, "locator-drift");
  assert.equal(custom.provenance.model, "heuristic");
});

test("custom humanFloor changes the human-route decision", async () => {
  const highHuman: Thresholds = { ...DEFAULT_THRESHOLDS, humanFloor: 0.75 };
  const agent = fakeAgent("real-regression", 0.7);

  const res = await classifyStage2(makeBundle(), { agent, thresholds: highHuman });
  assert.equal(res.source, "agent");
  assert.equal(res.route, "human");
});
