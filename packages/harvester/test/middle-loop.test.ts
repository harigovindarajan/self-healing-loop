import { test } from "node:test";
import assert from "node:assert/strict";
import {
  recordOutcomes,
  outcomeFromGroundTruth,
  DEFAULT_MIDDLE_LOOP_THRESHOLDS,
  type MiddleLoopThresholds,
  type SettledHeal,
  type Row,
} from "../src/index.js";
import type { QueryResult } from "../src/index.js";

// ── fake client ─────────────────────────────────────────────────────────────
//
// Offline HarvesterClient: serves a per-strategy `locator_strategies` row from an in-memory map
// (keyed by the strategy_id param the SELECT binds), and records every write so the test can assert
// exactly which heal_outcomes were appended and how the strategy rows moved. No pg, no network —
// the seam the OFFLINE rule requires.

interface StrategyState {
  strategy_id: string;
  pattern: string;
  stability_score: string;
  success_rate: string;
  demoted: boolean;
}

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

class FakeStrategyClient {
  readonly calls: RecordedQuery[] = [];
  constructor(private readonly strategies: Map<string, StrategyState>) {}

  query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    this.calls.push({ sql, params });

    // SELECT one strategy by id.
    if (sql.includes("SELECT strategy_id") && sql.includes("WHERE strategy_id = $1")) {
      const id = String(params[0]);
      const s = this.strategies.get(id);
      return Promise.resolve({ rows: s ? [s as unknown as Row] : [] });
    }
    return Promise.resolve({ rows: [] });
  }

  callsMatching(needle: string): RecordedQuery[] {
    return this.calls.filter((c) => c.sql.includes(needle));
  }
}

function strategy(over: Partial<StrategyState> = {}): StrategyState {
  return {
    strategy_id: "s-role",
    pattern: "getByRole",
    stability_score: "0.700",
    success_rate: "0.600",
    demoted: false,
    ...over,
  };
}

let idSeq = 0;
const deterministicId = () => `oc-${++idSeq}`;

// ── tests ─────────────────────────────────────────────────────────────────────

test("oracle maps ground truth to outcome: heal-able+green→merged, trap or red→reverted", () => {
  assert.equal(outcomeFromGroundTruth({ healable: true, groundTruthTestPassed: true }), "merged");
  // heal-masks-a-bug trap: healable=false → reverted even if the test greened
  assert.equal(outcomeFromGroundTruth({ healable: false, groundTruthTestPassed: true }), "reverted");
  // a heal-able fault whose patched test never greened → reverted
  assert.equal(outcomeFromGroundTruth({ healable: true, groundTruthTestPassed: false }), "reverted");
});

test("a merged heal raises the strategy's success_rate and appends a merged outcome event", async () => {
  idSeq = 0;
  const strategies = new Map([["s-role", strategy({ success_rate: "0.600", stability_score: "0.700" })]]);
  const client = new FakeStrategyClient(strategies);

  const heals: SettledHeal[] = [
    { healId: "h1", strategyId: "s-role", signature: "sig-drift", outcome: "merged", prNumber: 42 },
  ];
  const report = await recordOutcomes(heals, { client, newId: deterministicId });

  // success_rate ROSE: 0.600 + default 0.05 rise = 0.650
  assert.equal(report.adjustments.length, 1);
  const adj = report.adjustments[0]!;
  assert.equal(adj.outcome, "merged");
  assert.equal(adj.previousSuccessRate, 0.6);
  assert.equal(adj.newSuccessRate, 0.65, "0.600 + 0.05 rise");
  assert.ok(adj.newSuccessRate > adj.previousSuccessRate, "success_rate rises on merged");
  assert.equal(adj.demoted, false);

  // The outcome event was APPENDED (not an UPDATE on heals), with outcome='merged'.
  const events = client.callsMatching("INSERT INTO heal_outcomes");
  assert.equal(events.length, 1);
  assert.equal(events[0]!.params[1], "h1", "heal_id bound");
  assert.equal(events[0]!.params[2], "merged", "outcome='merged'");
  assert.equal(events[0]!.params[3], 42, "pr_number carried");

  // The strategy was raised via the rise UPDATE with the new success_rate.
  const rises = client.callsMatching("demoted = false, usage_count = usage_count + 1, last_used_at");
  assert.equal(rises.length, 1, "one rise UPDATE");
  assert.equal(rises[0]!.params[0], "s-role");
  assert.equal(rises[0]!.params[1], 0.65, "success_rate param is the raised value");
});

test("a reverted heal decays the strategy's success_rate and demotes it past the floor", async () => {
  idSeq = 0;
  // Start just above the demote floor (0.4) so one default 0.6× decay pushes it under.
  const strategies = new Map([["s-role", strategy({ success_rate: "0.500", stability_score: "0.700" })]]);
  const client = new FakeStrategyClient(strategies);

  const heals: SettledHeal[] = [
    { healId: "h2", strategyId: "s-role", signature: "sig-masks-bug", outcome: "reverted" },
  ];
  const report = await recordOutcomes(heals, { client, newId: deterministicId });

  const adj = report.adjustments[0]!;
  assert.equal(adj.outcome, "reverted");
  assert.equal(adj.previousSuccessRate, 0.5);
  assert.equal(adj.newSuccessRate, 0.3, "0.500 × 0.6 decay = 0.300");
  assert.ok(adj.newSuccessRate < adj.previousSuccessRate, "success_rate decays on reverted");
  assert.ok(adj.newStability < adj.previousStability, "stability decays on reverted");
  assert.equal(adj.demoted, true, "0.300 ≤ 0.4 floor → demoted");

  // The decay UPDATE flipped demoted = true ($4).
  const decays = client.callsMatching("demoted = $4, usage_count = usage_count + 1 WHERE strategy_id");
  assert.equal(decays.length, 1);
  assert.equal(decays[0]!.params[0], "s-role");
  assert.equal(decays[0]!.params[1], 0.3, "decayed success_rate");
  assert.equal(decays[0]!.params[3], true, "demoted flag set");

  // The reverted outcome was appended as an event.
  const events = client.callsMatching("INSERT INTO heal_outcomes");
  assert.equal(events[0]!.params[2], "reverted");
});

test("a single revert that stays above the floor decays but does NOT demote", async () => {
  idSeq = 0;
  // 0.900 × 0.6 = 0.540, still > 0.4 floor → no demotion.
  const strategies = new Map([["s-role", strategy({ success_rate: "0.900" })]]);
  const client = new FakeStrategyClient(strategies);

  const report = await recordOutcomes(
    [{ healId: "h3", strategyId: "s-role", signature: "sig", outcome: "reverted" }],
    { client, newId: deterministicId },
  );
  const adj = report.adjustments[0]!;
  assert.equal(adj.newSuccessRate, 0.54, "0.900 × 0.6 decay");
  assert.equal(adj.demoted, false, "0.540 > 0.4 floor → not demoted");
});

test("thresholds are injected — a gentler decay changes the outcome", async () => {
  idSeq = 0;
  const gentle: MiddleLoopThresholds = { ...DEFAULT_MIDDLE_LOOP_THRESHOLDS, successDecay: 0.95 };
  const strategies = new Map([["s-role", strategy({ success_rate: "0.500" })]]);
  const client = new FakeStrategyClient(strategies);

  const report = await recordOutcomes(
    [{ healId: "h4", strategyId: "s-role", signature: "sig", outcome: "reverted" }],
    { client, thresholds: gentle, newId: deterministicId },
  );
  const adj = report.adjustments[0]!;
  assert.equal(adj.newSuccessRate, 0.475, "0.500 × 0.95 gentle decay");
  assert.equal(adj.demoted, false, "0.475 > 0.4 floor → a gentler decay spares it from demotion");
});

test("records the event even when the strategy row is gone, but makes no strategy write", async () => {
  idSeq = 0;
  const client = new FakeStrategyClient(new Map()); // no strategies at all
  const report = await recordOutcomes(
    [{ healId: "h5", strategyId: "missing", signature: "sig", outcome: "merged" }],
    { client, newId: deterministicId },
  );

  assert.equal(report.recorded, 1, "the outcome event is still appended");
  assert.equal(report.adjustments.length, 0, "no strategy → no adjustment");
  assert.equal(client.callsMatching("INSERT INTO heal_outcomes").length, 1);
  assert.equal(client.callsMatching("UPDATE locator_strategies").length, 0, "no strategy write");
});

test("a mixed batch records both outcomes and moves each strategy the right way", async () => {
  idSeq = 0;
  const strategies = new Map([
    ["s-good", strategy({ strategy_id: "s-good", success_rate: "0.600" })],
    ["s-bad", strategy({ strategy_id: "s-bad", success_rate: "0.500" })],
  ]);
  const client = new FakeStrategyClient(strategies);

  const report = await recordOutcomes(
    [
      { healId: "h-a", strategyId: "s-good", signature: "drift", outcome: "merged" },
      { healId: "h-b", strategyId: "s-bad", signature: "trap", outcome: "reverted" },
    ],
    { client, newId: deterministicId },
  );

  assert.equal(report.recorded, 2);
  const good = report.adjustments.find((a) => a.strategyId === "s-good")!;
  const bad = report.adjustments.find((a) => a.strategyId === "s-bad")!;
  assert.ok(good.newSuccessRate > good.previousSuccessRate, "merged → rose");
  assert.ok(bad.newSuccessRate < bad.previousSuccessRate, "reverted → decayed");
  assert.equal(bad.demoted, true, "0.500 × 0.6 = 0.300 ≤ 0.4 → demoted");
});

test("an empty batch does nothing and issues no writes", async () => {
  const client = new FakeStrategyClient(new Map());
  const report = await recordOutcomes([], { client, newId: deterministicId });
  assert.equal(report.recorded, 0);
  assert.deepEqual(report.adjustments, []);
  assert.equal(client.calls.length, 0);
});
