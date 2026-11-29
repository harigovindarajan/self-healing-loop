/**
 * Locator-strategy scoring — pure helpers that decide how a strategy's stability_score moves, given
 * the injected {@link HarvestThresholds}. harvest.ts does the SQL UPDATEs; these just compute the
 * target score and the audit reason, so the policy is testable without a DB.
 *
 * Two forces act on a strategy:
 *   1. winning a promoted drift cluster → bump (its locators keep surviving review).
 *   2. a low success_rate (the locators it generates keep getting reverted) → demote.
 * Scores are clamped to [0,1]; demotion also flips locator_strategies.demoted = true so the healer's
 * ranking index (idx_strategies_score WHERE NOT demoted) stops surfacing it.
 */
import type { Row } from "./client.js";
import type { HarvestThresholds } from "./config.js";
import type { StrategyAdjustment } from "./types.js";

const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function num(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

/** Compute the bump for a winning strategy. Returns null if it doesn't move (already maxed). */
export function bumpFor(
  strategyId: string,
  pattern: string,
  currentScore: number,
  t: HarvestThresholds,
  reason: string,
): StrategyAdjustment | null {
  const newScore = clamp01(currentScore + t.stabilityBump);
  if (newScore === currentScore) return null;
  return {
    strategyId,
    pattern,
    previousScore: currentScore,
    newScore,
    action: "bumped",
    reason,
  };
}

/** Compute the demotion for a weak strategy. Returns null if it doesn't qualify. */
export function demoteFor(
  strategyId: string,
  pattern: string,
  currentScore: number,
  successRate: number,
  alreadyDemoted: boolean,
  t: HarvestThresholds,
): StrategyAdjustment | null {
  if (alreadyDemoted) return null;
  if (successRate >= t.strategyDemoteFloor) return null;
  const newScore = clamp01(currentScore - t.stabilityDrop);
  return {
    strategyId,
    pattern,
    previousScore: currentScore,
    newScore,
    action: "demoted",
    reason: `success_rate ${successRate.toFixed(3)} < demote floor ${t.strategyDemoteFloor}`,
  };
}

/**
 * Decide demotions across every `locator_strategies` row. A strategy that won a promoted cluster is
 * NEVER demoted in the same pass (its id is in `winners`), even if its historical success_rate is
 * low — the fresh evidence outranks the stale rate. Rows are expected to carry strategy_id, pattern,
 * stability_score, success_rate, demoted.
 */
export function demotions(
  rows: Row[],
  winners: ReadonlySet<string>,
  t: HarvestThresholds,
): StrategyAdjustment[] {
  const out: StrategyAdjustment[] = [];
  for (const row of rows) {
    const strategyId = str(row.strategy_id);
    if (!strategyId || winners.has(strategyId)) continue;
    const adj = demoteFor(
      strategyId,
      str(row.pattern),
      num(row.stability_score),
      num(row.success_rate),
      row.demoted === true,
      t,
    );
    if (adj) out.push(adj);
  }
  return out;
}
