/**
 * runHarvest — the weekly harvest pass (HANDOFF §4, outer loop). One function, four jobs, all DB
 * access through the injected {@link HarvesterClient} (no real Postgres in tests):
 *
 *   1. CLUSTER recurring `flake_signatures` (by the test-set they implicate).
 *   2. PROMOTE high-precision locator-drift clusters into `patterns(status='active')` with a
 *      structured `proposed_heuristic` the classifier/healer can act on.
 *   3. BUMP the winning `locator_strategies.stability_score` for each promoted cluster; DEMOTE weak
 *      strategies (low success_rate, not already demoted) and flip their `demoted` flag.
 *   4. FILE repeated-fix tickets for tests healed more than `repeatedFixFloor` times.
 *
 * The function is read-then-write: it gathers every input first (pure clustering/scoring lives in
 * cluster.ts / strategies.ts / tickets.ts), then issues the writes, then returns a full
 * {@link HarvestReport} for audit. Thresholds are injected (refinement A); nothing here is a module
 * constant or mutated global.
 *
 * Boundary: imports @shl/core + @shl/db only (via the structural {@link HarvesterClient}). It imports
 * no other adapter — enforced by dependency-cruiser.
 */
import { randomUUID } from "node:crypto";
import type { HarvesterClient, Row } from "./client.js";
import { DEFAULT_HARVEST_THRESHOLDS, type HarvestThresholds } from "./config.js";
import { clusterFlakeSignatures, clusterLocatorDrift, type DriftHealRow } from "./cluster.js";
import { demotions, bumpFor } from "./strategies.js";
import { repeatedFixTickets } from "./tickets.js";
import type {
  DriftCluster,
  HarvestReport,
  ProposedHeuristic,
  PromotedPattern,
  StrategyAdjustment,
} from "./types.js";

export interface HarvestDeps {
  client: HarvesterClient;
  thresholds?: HarvestThresholds;
  /** Override the id generator (tests pass a deterministic stub); defaults to crypto.randomUUID. */
  newId?: () => string;
}

// ──────────────────────────────────────────────────────────────────────────────────────────────
// SQL — every statement the harvest issues, kept together so the queries the fake must answer are
// discoverable in one place. Reads pull the raw evidence; writes are parameterised (never string-
// interpolated) so the harvester role's privileges are the only thing that can perform them.
// ──────────────────────────────────────────────────────────────────────────────────────────────

const SELECT_FLAKES =
  "SELECT signature_hash, test_ids, occurrence_count, exemplar_trace_id FROM flake_signatures";

// Acted locator-drift heals joined to their classification, their latest settled outcome, and the
// locator strategy whose pattern produced the surviving locator. The harvest scores precision from
// the `outcome` column this returns. (The exact join is the orchestrator's to tune against the live
// schema; the fake supplies pre-joined rows in tests.)
const SELECT_DRIFT_HEALS =
  "SELECT h.failure_id, h.test_id, h.new_locator, s.pattern AS strategy, s.strategy_id, " +
  "  o.outcome " +
  "FROM heals h " +
  "JOIN classifications c ON c.failure_id = h.failure_id AND c.bucket = 'locator-drift' " +
  "LEFT JOIN LATERAL (" +
  "  SELECT outcome FROM heal_outcomes WHERE heal_id = h.heal_id ORDER BY observed_at DESC LIMIT 1" +
  ") o ON true " +
  "LEFT JOIN locator_strategies s ON h.new_locator LIKE '%' || s.pattern || '%'";

const SELECT_STRATEGIES =
  "SELECT strategy_id, pattern, stability_score, success_rate, demoted FROM locator_strategies";

const SELECT_HEALS_FOR_TICKETS =
  "SELECT test_id, original_locator, new_locator FROM heals ORDER BY test_id";

const INSERT_PATTERN =
  "INSERT INTO patterns " +
  "(pattern_id, description, evidence_failure_ids, proposed_heuristic, status, precision_observed, promoted_at) " +
  "VALUES ($1, $2, $3, $4, 'active', $5, now())";

const BUMP_STRATEGY =
  "UPDATE locator_strategies SET stability_score = $2, last_used_at = now() WHERE strategy_id = $1";

const DEMOTE_STRATEGY =
  "UPDATE locator_strategies SET stability_score = $2, demoted = true WHERE strategy_id = $1";

// ──────────────────────────────────────────────────────────────────────────────────────────────

function rowsOf(result: { rows: Row[] } | undefined): Row[] {
  return result?.rows ?? [];
}

/** Build the structured rule a promoted locator-drift cluster carries into patterns.proposed_heuristic. */
function heuristicFor(cluster: DriftCluster, signatures: string[]): ProposedHeuristic {
  return {
    kind: "locator-strategy",
    bucket: "locator-drift",
    preferStrategy: cluster.strategy,
    signatures,
    precision: cluster.precision,
  };
}

/**
 * Run the weekly harvest. Idempotent at the policy level: promotions are gated on precision + support
 * floors, demotions skip already-demoted rows and never touch a cluster's winner, so re-running on an
 * unchanged window promotes/demotes nothing new (it will insert fresh pattern rows, which the caller
 * dedups by evidence — outside this function's contract).
 */
export async function runHarvest(deps: HarvestDeps): Promise<HarvestReport> {
  const { client } = deps;
  const t = deps.thresholds ?? DEFAULT_HARVEST_THRESHOLDS;
  const newId = deps.newId ?? randomUUID;

  // ── 1. Read all evidence up front ──────────────────────────────────────────────────────────
  const [flakeRes, driftRes, stratRes, healRes] = await Promise.all([
    client.query(SELECT_FLAKES),
    client.query(SELECT_DRIFT_HEALS),
    client.query(SELECT_STRATEGIES),
    client.query(SELECT_HEALS_FOR_TICKETS),
  ]);

  const flakeClusters = clusterFlakeSignatures(rowsOf(flakeRes));
  const driftClusters = clusterLocatorDrift(rowsOf(driftRes) as DriftHealRow[]);

  // Map strategy pattern → flake signatures touching the same tests, so a promoted pattern names the
  // signatures it explains (best-effort; empty when no flake overlap).
  const signaturesForTests = (testIds: string[]): string[] => {
    const wanted = new Set(testIds);
    const sigs = new Set<string>();
    for (const fc of flakeClusters) {
      if (fc.testIds.some((id) => wanted.has(id))) for (const s of fc.signatures) sigs.add(s);
    }
    return [...sigs];
  };

  // ── 2. PROMOTE high-precision drift clusters → patterns(status='active') ────────────────────
  const promotedPatterns: PromotedPattern[] = [];
  const winners = new Set<string>(); // strategy_ids that won a promotion (shielded from demotion)
  const strategyAdjustments: StrategyAdjustment[] = [];

  // current scores by strategy_id, for the bump math
  const scoreById = new Map<string, number>();
  for (const row of rowsOf(stratRes)) {
    const id = typeof row.strategy_id === "string" ? row.strategy_id : "";
    if (id) scoreById.set(id, toNum(row.stability_score));
  }

  for (const cluster of driftClusters) {
    const qualifies =
      cluster.precision >= t.promotePrecisionFloor &&
      cluster.evidenceFailureIds.length >= t.promoteSupportFloor;
    if (!qualifies) continue;

    const signatures = signaturesForTests(cluster.testIds);
    const pattern: PromotedPattern = {
      patternId: newId(),
      description: `Locator drift on ${cluster.testIds.length} test(s) reliably healed by strategy "${cluster.strategy}" (precision ${cluster.precision.toFixed(2)}, ${cluster.merged}/${cluster.acted}).`,
      evidenceFailureIds: cluster.evidenceFailureIds,
      proposedHeuristic: heuristicFor(cluster, signatures),
      precisionObserved: round2(cluster.precision),
    };
    await client.query(INSERT_PATTERN, [
      pattern.patternId,
      pattern.description,
      pattern.evidenceFailureIds,
      JSON.stringify(pattern.proposedHeuristic),
      pattern.precisionObserved,
    ]);
    promotedPatterns.push(pattern);

    // ── 3a. BUMP the winning strategy ─────────────────────────────────────────────────────────
    if (cluster.strategyId) {
      winners.add(cluster.strategyId);
      const current = scoreById.get(cluster.strategyId) ?? 0.5;
      const adj = bumpFor(
        cluster.strategyId,
        cluster.strategy,
        current,
        t,
        `won promoted pattern (precision ${cluster.precision.toFixed(2)})`,
      );
      if (adj) {
        await client.query(BUMP_STRATEGY, [adj.strategyId, adj.newScore]);
        strategyAdjustments.push(adj);
        scoreById.set(cluster.strategyId, adj.newScore);
      }
    }
  }

  // ── 3b. DEMOTE weak strategies (skip winners) ───────────────────────────────────────────────
  for (const adj of demotions(rowsOf(stratRes), winners, t)) {
    await client.query(DEMOTE_STRATEGY, [adj.strategyId, adj.newScore]);
    strategyAdjustments.push(adj);
  }

  // ── 4. FILE repeated-fix tickets ────────────────────────────────────────────────────────────
  const repeatedFixTicketList = repeatedFixTickets(rowsOf(healRes), t);

  return {
    flakeClusters,
    driftClusters,
    promotedPatterns,
    strategyAdjustments,
    repeatedFixTickets: repeatedFixTicketList,
  };
}

function toNum(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
