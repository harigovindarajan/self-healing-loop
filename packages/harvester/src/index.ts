/**
 * @shl/harvester — the weekly harvest that grows the knowledge base from the persisted heals.
 *
 * In one pass {@link runHarvest}:
 *   - CLUSTERS recurring `flake_signatures` by the tests they implicate;
 *   - PROMOTES high-precision locator-drift clusters into `patterns(status='active')`, each carrying
 *     a structured {@link ProposedHeuristic} the classifier/healer can act on;
 *   - BUMPS the winning `locator_strategies.stability_score` and DEMOTES weak strategies;
 *   - FILES repeated-fix tickets for tests the loop keeps healing.
 *
 * Alongside the weekly harvest, the package owns the MIDDLE LOOP ({@link recordOutcomes}): the
 * ground-truth-as-oracle that reacts to ONE settled PR outcome at a time — a merged heal raises its
 * locator strategy's success_rate, a reverted heal decays and (past the floor) demotes it — so the
 * knowledge base tracks reality between the slower weekly harvests.
 *
 * Every threshold is injected config ({@link HarvestThresholds} / {@link MiddleLoopThresholds},
 * refinement A) and every DB touch goes through the injected {@link HarvesterClient} — so the whole
 * harvest and middle loop are unit-tested offline with a fake client and no Postgres. Production
 * binds `harvesterClient().query.bind(...)` from @shl/db.
 *
 * Boundary: imports @shl/core + @shl/db only. It is an adapter and imports no other adapter
 * (enforced by dependency-cruiser).
 */
export const PACKAGE_NAME = "@shl/harvester" as const;

export { runHarvest, type HarvestDeps } from "./harvest.js";
export {
  recordOutcomes,
  outcomeFromGroundTruth,
  type MiddleLoopDeps,
  type MiddleLoopReport,
  type SettledHeal,
  type SettledOutcome,
  type StrategyOutcomeAdjustment,
} from "./middle-loop.js";
export {
  DEFAULT_HARVEST_THRESHOLDS,
  type HarvestThresholds,
  DEFAULT_MIDDLE_LOOP_THRESHOLDS,
  type MiddleLoopThresholds,
} from "./config.js";
export {
  clusterFlakeSignatures,
  clusterLocatorDrift,
  type DriftHealRow,
} from "./cluster.js";
export { bumpFor, demoteFor, demotions } from "./strategies.js";
export { repeatedFixTickets } from "./tickets.js";
export type { HarvesterClient, QueryResult, Row } from "./client.js";
export type {
  FlakeCluster,
  DriftCluster,
  PromotedPattern,
  ProposedHeuristic,
  StrategyAdjustment,
  RepeatedFixTicket,
  HarvestReport,
} from "./types.js";
