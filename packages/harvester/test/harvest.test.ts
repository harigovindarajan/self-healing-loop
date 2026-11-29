import { test } from "node:test";
import assert from "node:assert/strict";
import { runHarvest, DEFAULT_HARVEST_THRESHOLDS, type HarvestThresholds } from "../src/index.js";
import { FakeHarvesterClient } from "./helpers/fake-client.js";
import type { Row } from "../src/index.js";

// Distinguishing SQL substrings the fake matches reads on (each appears in exactly one statement).
const SQL = {
  flakes: "flake_signatures",
  drift: "'locator-drift'", // only the drift-heals join filters on the bucket
  strategies: "success_rate, demoted FROM locator_strategies",
  ticketHeals: "ORDER BY test_id", // only the tickets read orders by test_id
} as const;

const BUMP_SQL = "SET stability_score = $2, last_used_at = now()";
const DEMOTE_SQL = "SET stability_score = $2, demoted = true";

let idSeq = 0;
const deterministicId = () => `pattern-${++idSeq}`;

/**
 * A window with ONE high-precision locator-drift cluster (strategy "getByRole" — 4 acted heals, all
 * merged → precision 1.0), a competing weak strategy ("nth-child" — success_rate 0.2), and a test
 * healed 3 times. Exactly the shape the task's three assertions need.
 */
function fixtures(): Record<string, Row[]> {
  const driftHeals: Row[] = [
    // winning strategy: getByRole — 4 distinct failures, all merged
    { failure_id: "f1", test_id: "settings.spec.ts > a", strategy: "getByRole", strategy_id: "s-win", outcome: "merged" },
    { failure_id: "f2", test_id: "settings.spec.ts > b", strategy: "getByRole", strategy_id: "s-win", outcome: "merged" },
    { failure_id: "f3", test_id: "login.spec.ts > c", strategy: "getByRole", strategy_id: "s-win", outcome: "edited-merged" },
    { failure_id: "f4", test_id: "login.spec.ts > d", strategy: "getByRole", strategy_id: "s-win", outcome: "merged" },
    // a pending heal for the same strategy — must NOT count toward precision
    { failure_id: "f5", test_id: "login.spec.ts > e", strategy: "getByRole", strategy_id: "s-win", outcome: "pending" },
    // a different, low-precision strategy that should NOT be promoted (1 merged / 2 acted = 0.5)
    { failure_id: "f6", test_id: "x.spec.ts > a", strategy: "nth-child", strategy_id: "s-weak", outcome: "merged" },
    { failure_id: "f7", test_id: "x.spec.ts > b", strategy: "nth-child", strategy_id: "s-weak", outcome: "reverted" },
  ];

  const strategies: Row[] = [
    { strategy_id: "s-win", pattern: "getByRole", stability_score: "0.700", success_rate: "0.900", demoted: false },
    { strategy_id: "s-weak", pattern: "nth-child", stability_score: "0.500", success_rate: "0.200", demoted: false },
  ];

  const flakes: Row[] = [
    { signature_hash: "sig_aaa", test_ids: ["settings.spec.ts > a"], occurrence_count: "5", exemplar_trace_id: "t1" },
    { signature_hash: "sig_bbb", test_ids: ["settings.spec.ts > a"], occurrence_count: "3", exemplar_trace_id: "t2" },
    { signature_hash: "sig_ccc", test_ids: ["other.spec.ts > z"], occurrence_count: "2", exemplar_trace_id: "t3" },
  ];

  // three heals on the SAME test → one repeated-fix ticket
  const ticketHeals: Row[] = [
    { test_id: "flaky.spec.ts > z", original_locator: "getByText(Save)", new_locator: "getByRole(button, Save)" },
    { test_id: "flaky.spec.ts > z", original_locator: "getByText(Save)", new_locator: "getByRole(button, Save)" },
    { test_id: "flaky.spec.ts > z", original_locator: "#save", new_locator: "getByRole(button, Save)" },
    { test_id: "calm.spec.ts > q", original_locator: "#a", new_locator: "#b" }, // only once → no ticket
  ];

  return {
    [SQL.flakes]: flakes,
    [SQL.drift]: driftHeals,
    [SQL.strategies]: strategies,
    [SQL.ticketHeals]: ticketHeals,
  };
}

test("promotes a high-precision locator-drift cluster to an active pattern with a proposed_heuristic", async () => {
  idSeq = 0;
  const client = new FakeHarvesterClient(fixtures());
  const report = await runHarvest({ client, newId: deterministicId });

  assert.equal(report.promotedPatterns.length, 1, "exactly the getByRole cluster is promoted");
  const promoted = report.promotedPatterns[0];
  assert.equal(promoted.precisionObserved, 1, "4/4 merged → precision 1.0");
  assert.equal(promoted.evidenceFailureIds.length, 4, "only the 4 settled heals back it (pending excluded)");
  assert.ok(promoted.proposedHeuristic, "carries a proposed_heuristic");
  assert.equal(promoted.proposedHeuristic.kind, "locator-strategy");
  assert.equal(promoted.proposedHeuristic.bucket, "locator-drift");
  assert.equal(promoted.proposedHeuristic.preferStrategy, "getByRole");

  // It was actually INSERTed as status='active' with the heuristic serialized to JSONB.
  const inserts = client.callsMatching("INSERT INTO patterns");
  assert.equal(inserts.length, 1);
  assert.ok(inserts[0].sql.includes("'active'"), "inserted with status='active'");
  const heuristicParam = JSON.parse(inserts[0].params[3] as string);
  assert.equal(heuristicParam.preferStrategy, "getByRole");
  assert.equal(inserts[0].params[4], 1, "precision_observed param is 1.0");
});

test("bumps the winning strategy's stability_score", async () => {
  idSeq = 0;
  const client = new FakeHarvesterClient(fixtures());
  const report = await runHarvest({ client, newId: deterministicId });

  const bump = report.strategyAdjustments.find((a) => a.action === "bumped");
  assert.ok(bump, "the winning strategy was bumped");
  assert.equal(bump.strategyId, "s-win");
  assert.equal(bump.previousScore, 0.7);
  assert.equal(bump.newScore, 0.75, "0.700 + default 0.05 bump");

  const bumpWrites = client.callsMatching(BUMP_SQL);
  assert.equal(bumpWrites.length, 1, "one UPDATE bumped the winner");
  assert.equal(bumpWrites[0].params[0], "s-win");
  assert.equal(bumpWrites[0].params[1], 0.75);
});

test("demotes a weak strategy and flips its demoted flag", async () => {
  idSeq = 0;
  const client = new FakeHarvesterClient(fixtures());
  const report = await runHarvest({ client, newId: deterministicId });

  const demote = report.strategyAdjustments.find((a) => a.action === "demoted");
  assert.ok(demote, "the weak strategy was demoted");
  assert.equal(demote.strategyId, "s-weak");
  assert.equal(demote.previousScore, 0.5);
  assert.equal(demote.newScore, 0.35, "0.500 - default 0.15 drop");

  const demoteWrites = client.callsMatching(DEMOTE_SQL);
  assert.equal(demoteWrites.length, 1, "one UPDATE demoted the weak strategy");
  assert.equal(demoteWrites[0].params[0], "s-weak");
});

test("files a repeated-fix ticket for a test healed past the floor, not for a one-off", async () => {
  idSeq = 0;
  const client = new FakeHarvesterClient(fixtures());
  const report = await runHarvest({ client, newId: deterministicId });

  assert.equal(report.repeatedFixTickets.length, 1);
  const ticket = report.repeatedFixTickets[0];
  assert.equal(ticket.testId, "flaky.spec.ts > z");
  assert.equal(ticket.healCount, 3);
  assert.equal(ticket.exemplars.length, 2, "two distinct original→new pairs, deduped");
  assert.ok(ticket.title.includes("flaky.spec.ts > z"));
});

test("clusters recurring flake signatures by the tests they implicate", async () => {
  idSeq = 0;
  const client = new FakeHarvesterClient(fixtures());
  const report = await runHarvest({ client, newId: deterministicId });

  // sig_aaa + sig_bbb hit the same test → one cluster of 2; sig_ccc is its own.
  const merged = report.flakeClusters.find((c) => c.signatures.length === 2);
  assert.ok(merged, "the two co-located signatures clustered together");
  assert.equal(merged.occurrences, 8, "5 + 3 summed");
  assert.equal(report.flakeClusters.length, 2);
});

test("a winning strategy with a low historical success_rate is shielded from demotion", async () => {
  idSeq = 0;
  // Make the winner ALSO look weak historically; fresh promotion evidence must outrank it.
  const fx = fixtures();
  fx[SQL.strategies] = [
    { strategy_id: "s-win", pattern: "getByRole", stability_score: "0.700", success_rate: "0.100", demoted: false },
    { strategy_id: "s-weak", pattern: "nth-child", stability_score: "0.500", success_rate: "0.200", demoted: false },
  ];
  const client = new FakeHarvesterClient(fx);
  const report = await runHarvest({ client, newId: deterministicId });

  const winnerDemoted = report.strategyAdjustments.some(
    (a) => a.strategyId === "s-win" && a.action === "demoted",
  );
  assert.equal(winnerDemoted, false, "winner is never demoted in the same pass");
  assert.ok(report.strategyAdjustments.some((a) => a.strategyId === "s-win" && a.action === "bumped"));
});

test("nothing is promoted when support is below the floor (one lucky heal is not a pattern)", async () => {
  idSeq = 0;
  const fx = fixtures();
  // single settled heal for the winning strategy → support 1 < floor 3
  fx[SQL.drift] = [
    { failure_id: "f1", test_id: "t > a", strategy: "getByRole", strategy_id: "s-win", outcome: "merged" },
  ];
  const client = new FakeHarvesterClient(fx);
  const report = await runHarvest({ client, newId: deterministicId });

  assert.equal(report.promotedPatterns.length, 0, "precision 1.0 but support 1 → not promoted");
  assert.equal(client.callsMatching("INSERT INTO patterns").length, 0);
});

test("thresholds are injected — a stricter precision floor blocks an otherwise-promotable cluster", async () => {
  idSeq = 0;
  const strict: HarvestThresholds = { ...DEFAULT_HARVEST_THRESHOLDS, promotePrecisionFloor: 1.01 };
  const client = new FakeHarvesterClient(fixtures());
  const report = await runHarvest({ client, thresholds: strict, newId: deterministicId });

  assert.equal(report.promotedPatterns.length, 0, "no cluster can clear a 1.01 precision floor");
  // And with no winner, the previously-shielded scenario doesn't apply: demotion still runs for the weak one.
  assert.ok(report.strategyAdjustments.some((a) => a.action === "demoted"));
});

test("an empty window does nothing and issues no writes", async () => {
  const client = new FakeHarvesterClient({});
  const report = await runHarvest({ client, newId: deterministicId });

  assert.deepEqual(report.promotedPatterns, []);
  assert.deepEqual(report.strategyAdjustments, []);
  assert.deepEqual(report.repeatedFixTickets, []);
  assert.deepEqual(report.flakeClusters, []);
  assert.equal(client.callsMatching("INSERT INTO patterns").length, 0);
  assert.equal(client.callsMatching("UPDATE locator_strategies").length, 0);
});
