/**
 * The MIDDLE LOOP — ground-truth-as-oracle (HANDOFF §4, the loop between the inner heal and the
 * weekly harvest). Where the weekly {@link runHarvest} mines the *accumulated* heal history, the
 * middle loop reacts to ONE settled outcome at a time and feeds it straight back into the learned
 * scores, so the knowledge base tracks reality between harvests.
 *
 * The oracle is the fault catalog's ground truth, not the classifier's guess (the same honesty the
 * run-matrix heal hook uses):
 *   - a heal on a genuinely heal-able fault, whose ground-truth-correct test PASSES after the patch
 *     → outcome `"merged"` (the locator survived; the fix was real).
 *   - a heal on the adversarial `heal-masks-a-bug` trap (`healable === false`) → outcome
 *     `"reverted"` (greening the test would have hidden a real bug; a human reverts it).
 *
 * For each settled outcome the loop:
 *   1. APPENDS a `heal_outcomes` event (append-only — never an in-place edit on `heals`, preserving
 *      the immutable audit from migration 0003/0004).
 *   2. UPDATES the `locator_strategies` row that produced the locator:
 *        merged   → success_rate RISES (and stability nudges up);
 *        reverted → success_rate DECAYS (and stability drops), and if that pushes it past
 *                   `decayDemoteFloor` the strategy is DEMOTED so the healer's ranking index
 *                   (`idx_strategies_score WHERE NOT demoted`) stops surfacing it.
 *
 * Every threshold is injected ({@link MiddleLoopThresholds}, refinement A) and every DB touch goes
 * through the injected {@link HarvesterClient} — so the whole loop is unit-tested offline with a
 * fake client and no Postgres. Production binds `harvesterClient().query.bind(...)`.
 *
 * Boundary: imports @shl/core (Bucket only, transitively via types) + the structural
 * {@link HarvesterClient}. It is part of the Harvester adapter and imports no other adapter
 * (enforced by dependency-cruiser).
 */
import { randomUUID } from "node:crypto";
import type { HarvesterClient, Row } from "./client.js";
import {
  DEFAULT_MIDDLE_LOOP_THRESHOLDS,
  type MiddleLoopThresholds,
} from "./config.js";

/** The only two terminal outcomes the oracle assigns. */
export type SettledOutcome = "merged" | "reverted";

/**
 * One settled heal the middle loop must score. The caller (the orchestrator, or the run-matrix on
 * the Mac) builds these from the catalog's ground truth — see {@link outcomeFromGroundTruth} for
 * the canonical mapping.
 */
export interface SettledHeal {
  /** The `heals.heal_id` whose outcome we are recording. */
  healId: string;
  /** The `locator_strategies.strategy_id` that produced the surviving/reverted locator. */
  strategyId: string;
  /** The failure signature this heal addressed — carried for audit/decay provenance. */
  signature: string;
  /** The oracle's verdict for this heal. */
  outcome: SettledOutcome;
  /** PR number, when one exists (shadow heals have none). */
  prNumber?: number;
}

/** What the middle loop did to one strategy, returned for audit. */
export interface StrategyOutcomeAdjustment {
  strategyId: string;
  signature: string;
  outcome: SettledOutcome;
  previousSuccessRate: number;
  newSuccessRate: number;
  previousStability: number;
  newStability: number;
  /** True when this revert pushed success_rate past the demote floor and we flipped `demoted`. */
  demoted: boolean;
}

/** The middle loop's audit record for one feedback pass. */
export interface MiddleLoopReport {
  recorded: number;
  adjustments: StrategyOutcomeAdjustment[];
}

export interface MiddleLoopDeps {
  client: HarvesterClient;
  thresholds?: MiddleLoopThresholds;
  /** Override the id generator (tests pass a deterministic stub); defaults to crypto.randomUUID. */
  newId?: () => string;
}

/**
 * The catalog-driven oracle: map a fault's ground truth + the post-heal test result into the
 * outcome a human merge/revert would have produced. Pure, so the orchestrator and the demo share
 * exactly one definition of "what counts as merged".
 *
 *   - The fault is genuinely heal-able (`healable !== false`) AND the ground-truth-correct test
 *     greened after the patch → the locator was right → `"merged"`.
 *   - Otherwise (the heal-masks-a-bug trap, where `healable === false`, or the patched test never
 *     greened) → `"reverted"`: accepting it would have masked a real bug, so a human reverts.
 */
export function outcomeFromGroundTruth(args: {
  healable: boolean;
  groundTruthTestPassed: boolean;
}): SettledOutcome {
  return args.healable && args.groundTruthTestPassed ? "merged" : "reverted";
}

// ──────────────────────────────────────────────────────────────────────────────────────────────
// SQL — the three statements the middle loop issues. The outcome is an APPEND-only event (never an
// UPDATE on `heals`); the strategy update is the only in-place write, on the table the Harvester
// role owns. All parameterised — never string-interpolated.
// ──────────────────────────────────────────────────────────────────────────────────────────────

const INSERT_OUTCOME =
  "INSERT INTO heal_outcomes (outcome_id, heal_id, outcome, pr_number, note) " +
  "VALUES ($1, $2, $3, $4, $5)";

const SELECT_STRATEGY =
  "SELECT strategy_id, pattern, stability_score, success_rate, demoted " +
  "FROM locator_strategies WHERE strategy_id = $1";

// Merged path: raise success_rate + nudge stability; clear `demoted` so a recovered strategy can be
// surfaced again.
const RISE_STRATEGY =
  "UPDATE locator_strategies SET success_rate = $2, stability_score = $3, " +
  "demoted = false, usage_count = usage_count + 1, last_used_at = now() WHERE strategy_id = $1";

// Reverted path: decay success_rate + stability; demote when success_rate fell past the floor.
const DECAY_STRATEGY =
  "UPDATE locator_strategies SET success_rate = $2, stability_score = $3, " +
  "demoted = $4, usage_count = usage_count + 1 WHERE strategy_id = $1";

// ──────────────────────────────────────────────────────────────────────────────────────────────

const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

function num(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Feed settled heal outcomes back into the knowledge base. Read-modify-write per heal: record the
 * outcome event, read the strategy's current scores, compute the new scores under the injected
 * thresholds, write them back. Returns a full {@link MiddleLoopReport} for audit.
 *
 * Idempotency note: outcome events are append-only by design, so re-running appends fresh events;
 * the score math is applied per call. Callers dedup settled heals before passing them in (one
 * settled heal → one feedback event), which keeps this function a pure function of its inputs.
 */
export async function recordOutcomes(
  heals: readonly SettledHeal[],
  deps: MiddleLoopDeps,
): Promise<MiddleLoopReport> {
  const { client } = deps;
  const t = deps.thresholds ?? DEFAULT_MIDDLE_LOOP_THRESHOLDS;
  const newId = deps.newId ?? randomUUID;

  const adjustments: StrategyOutcomeAdjustment[] = [];
  let recorded = 0;

  for (const h of heals) {
    // 1. APPEND the outcome event (immutable-audit-preserving).
    await client.query(INSERT_OUTCOME, [
      newId(),
      h.healId,
      h.outcome,
      h.prNumber ?? null,
      `middle-loop oracle: ${h.outcome} (signature ${h.signature})`,
    ]);
    recorded += 1;

    if (!h.strategyId) continue; // no strategy to score (e.g. a heuristic with no KB row)

    // 2. Read the current scores for the strategy that produced this locator.
    const res = await client.query(SELECT_STRATEGY, [h.strategyId]);
    const row: Row | undefined = res.rows[0];
    if (!row) continue; // strategy gone — nothing to adjust

    const prevSuccess = num(row.success_rate);
    const prevStability = num(row.stability_score);

    if (h.outcome === "merged") {
      const newSuccess = round3(clamp01(prevSuccess + t.successRise));
      const newStability = round3(clamp01(prevStability + t.stabilityRise));
      await client.query(RISE_STRATEGY, [h.strategyId, newSuccess, newStability]);
      adjustments.push({
        strategyId: h.strategyId,
        signature: h.signature,
        outcome: "merged",
        previousSuccessRate: prevSuccess,
        newSuccessRate: newSuccess,
        previousStability: prevStability,
        newStability,
        demoted: false,
      });
    } else {
      // reverted → decay
      const newSuccess = round3(clamp01(prevSuccess * t.successDecay));
      const newStability = round3(clamp01(prevStability - t.stabilityDecay));
      const demoted = newSuccess <= t.decayDemoteFloor;
      await client.query(DECAY_STRATEGY, [h.strategyId, newSuccess, newStability, demoted]);
      adjustments.push({
        strategyId: h.strategyId,
        signature: h.signature,
        outcome: "reverted",
        previousSuccessRate: prevSuccess,
        newSuccessRate: newSuccess,
        previousStability: prevStability,
        newStability,
        demoted,
      });
    }
  }

  return { recorded, adjustments };
}
