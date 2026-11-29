/**
 * Harvest thresholds — injected config, never module constants (refinement A).
 *
 * The weekly harvest is one big calibration surface: how precise must a locator-drift cluster be
 * before we PROMOTE it to an active pattern, how many independent failures must back it, how hard do
 * we reward the winning locator strategy and punish a weak one, and how many repeated fixes on one
 * test before we file a ticket. All of these are tuning knobs, so they travel as a passed-in
 * {@link HarvestThresholds} value. Calibration happens by passing different numbers — the harvest
 * function never reads a global and nothing here is mutated.
 */
export interface HarvestThresholds {
  /**
   * Minimum observed precision (merged ÷ acted heals) for a locator-drift cluster before it is
   * promoted to `patterns(status='active')`. High by design: an active pattern feeds the classifier
   * as a prior, so a wrong one is expensive.
   */
  promotePrecisionFloor: number;
  /**
   * Minimum number of distinct evidence failures a cluster needs before promotion. One lucky heal is
   * not a pattern; we require corroboration so a single fluke cannot mint an active rule.
   */
  promoteSupportFloor: number;
  /**
   * stability_score at/above which a locator strategy is treated as a "winner" and bumped. The
   * winning strategy in a promoted cluster is rewarded regardless, but standalone strategies above
   * this with a healthy success_rate also get a nudge.
   */
  strategyWinFloor: number;
  /**
   * success_rate below which a (non-demoted) strategy is demoted. A strategy that keeps losing — its
   * generated locators don't survive — is retired from the healer's ranking.
   */
  strategyDemoteFloor: number;
  /** Additive reward to a winning strategy's stability_score (clamped to [0,1]). */
  stabilityBump: number;
  /** Additive penalty to a demoted strategy's stability_score (clamped to [0,1]). */
  stabilityDrop: number;
  /**
   * Number of heals on the SAME test (by test_id) at/above which we file a repeated-fix ticket. A
   * test that keeps needing healing is a latent product/selector problem a human should own.
   */
  repeatedFixFloor: number;
}

/** Today's production numbers; the default when no thresholds are passed to the harvest. */
export const DEFAULT_HARVEST_THRESHOLDS: HarvestThresholds = {
  promotePrecisionFloor: 0.85,
  promoteSupportFloor: 3,
  strategyWinFloor: 0.7,
  strategyDemoteFloor: 0.4,
  stabilityBump: 0.05,
  stabilityDrop: 0.15,
  repeatedFixFloor: 3,
};

/**
 * Middle-loop (ground-truth-as-oracle) thresholds — also injected, never module constants
 * (refinement A). The middle loop runs FASTER than the weekly harvest: each settled PR outcome
 * immediately nudges the strategy that produced the locator, so confidence tracks reality between
 * harvests. These are the knobs for how hard one outcome moves a strategy:
 *
 *   - a `merged` heal proves its locator survived review → raise that strategy's success_rate
 *     (and nudge stability) toward 1.
 *   - a `reverted` heal proves the locator was wrong → decay the strategy's success_rate and
 *     stability, and if that drops it past `decayDemoteFloor`, flip `demoted = true` so the
 *     healer's ranking index stops surfacing it.
 *
 * Smaller steps than the harvest's bump/drop: the middle loop fires on every outcome, the harvest
 * only weekly, so per-event moves are gentler to avoid thrashing on a single noisy revert.
 */
export interface MiddleLoopThresholds {
  /** Additive reward to a merged strategy's success_rate (clamped to [0,1]). */
  successRise: number;
  /** Multiplicative decay applied to a reverted strategy's success_rate (in (0,1]). */
  successDecay: number;
  /** Additive nudge to a merged strategy's stability_score (clamped to [0,1]). */
  stabilityRise: number;
  /** Additive penalty to a reverted strategy's stability_score (clamped to [0,1]). */
  stabilityDecay: number;
  /**
   * success_rate at/below which a strategy decayed by a revert is demoted (`demoted = true`). A
   * strategy whose locators keep getting reverted is retired from the healer's ranking.
   */
  decayDemoteFloor: number;
}

/** Today's production numbers; the default when no thresholds are passed to the middle loop. */
export const DEFAULT_MIDDLE_LOOP_THRESHOLDS: MiddleLoopThresholds = {
  successRise: 0.05,
  successDecay: 0.6,
  stabilityRise: 0.03,
  stabilityDecay: 0.2,
  decayDemoteFloor: 0.4,
};
