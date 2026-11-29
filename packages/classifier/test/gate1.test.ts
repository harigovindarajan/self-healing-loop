import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { classify } from "../src/heuristics.js";
import { classifyStage2 } from "../src/classify2.js";
import { confusionMatrix, formatConfusion, gate1Failures, type Prediction } from "../src/confusion.js";
import type { LabelledBundle } from "../src/corpus.js";
import { BUCKETS } from "@shl/core";
import type { AgentClient, AgentClassificationResult } from "../src/agent.js";

function fakeEchoingAgent(heurBucket: string, heurConfidence: number): AgentClient {
  return {
    async classify(): Promise<AgentClassificationResult> {
      return {
        model: "fake/heuristic-echo",
        sessionId: "sess-gate1",
        verdict: {
          bucket: heurBucket as AgentClassificationResult["verdict"]["bucket"],
          confidence: heurConfidence,
          evidence: { rule: "echo", hits: [heurBucket] },
        },
      };
    },
    available: () => true,
    close: () => {},
  };
}

function loadFixtures(): LabelledBundle[] {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "labelled");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as LabelledBundle);
}

async function predictAll(fixtures: LabelledBundle[]): Promise<Prediction[]> {
  const preds: Prediction[] = [];
  for (const fx of fixtures) {
    const heur = classify(fx.bundle);
    const agent = fakeEchoingAgent(heur.bucket, 0.9);
    const res = await classifyStage2(fx.bundle, { agent });
    preds.push({ trueBucket: fx.trueBucket, predicted: res.bucket });
  }
  return preds;
}

test("GATE 1 harness runs end to end over the labelled fixtures (structural smoke)", async () => {
  const fixtures = loadFixtures();
  assert.ok(fixtures.length > 0, "expected at least one labelled fixture");

  const result = confusionMatrix(await predictAll(fixtures));
  console.log("\n=== STAGE-2 GATE-1 HARNESS (simulated agent, offline) ===");
  console.log(`fixtures: ${fixtures.length}`);
  console.log(formatConfusion(result));

  assert.equal(result.total, fixtures.length);
});

/** The corpus must be big enough for the precision bar to mean something. */
const MIN_FIXTURES = 30;

test("GATE 1 — the labelled corpus is large enough and covers every bucket", () => {
  const fixtures = loadFixtures();
  assert.ok(fixtures.length >= MIN_FIXTURES, `GATE 1 needs >= ${MIN_FIXTURES} labelled fixtures, found ${fixtures.length}`);
  for (const b of BUCKETS) assert.ok(fixtures.some((f) => f.trueBucket === b), `no fixture labelled ${b}`);
});

test("GATE 1 — locator-drift precision >= 0.90, no predicted bucket < 0.70", async () => {
  const result = confusionMatrix(await predictAll(loadFixtures()));
  assert.deepEqual(gate1Failures(result), []);
});
