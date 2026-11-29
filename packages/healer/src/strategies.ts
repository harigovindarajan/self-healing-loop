import type { AriaNode } from "./mcp-client.js";

// KB-ranked candidate locators.
//
// Given an ARIA snapshot's interactive nodes plus the learned KB (`locator_strategies`, ordered by
// stability_score), produce a ranked list of concrete Playwright locators for a heal to try. The
// ranking is layered:
//
//   1. SEED ranking — the project's locator hierarchy, encoded as a fixed kind order:
//        getByRole  >  getByLabel / getByText  >  getByTestId  >  CSS / XPath
//      This is the floor: even with an empty KB, candidates come out in this order.
//   2. KB ranking — the `locator_strategies` table is the learned overlay. A candidate whose
//      generated pattern matches a non-demoted strategy is boosted by that strategy's
//      stability_score, so a getByTestId the loop has *proven* stable can outrank a getByText that
//      merely sits higher in the seed hierarchy. Demoted strategies pull a candidate DOWN.
//
// Everything here is pure ranking logic over its inputs; the only side-effecting dependency — the KB
// read — is injected as a thunk (mirrors @shl/classifier's KbDeps), so unit tests pass a fake and
// run offline with no DB.

/** The locator families, in seed-priority order (index 0 = most preferred). */
export const STRATEGY_KINDS = [
  "getByRole",
  "getByLabel",
  "getByText",
  "getByTestId",
  "css",
  "xpath",
] as const;

export type StrategyKind = (typeof STRATEGY_KINDS)[number];

/** Seed weight per kind: higher = more preferred. Derived from STRATEGY_KINDS order. */
const SEED_WEIGHT: Record<StrategyKind, number> = STRATEGY_KINDS.reduce(
  (acc, kind, i) => {
    acc[kind] = STRATEGY_KINDS.length - i; // getByRole=6 … xpath=1
    return acc;
  },
  {} as Record<StrategyKind, number>,
);

/** One learned strategy row from `locator_strategies` (the KB accessor returns these). */
export interface KbStrategy {
  /** e.g. "getByRole(button, name)", "data-testid prefix=qa-". */
  pattern: string;
  /** numeric(4,3) in [0,1]; higher = more stable. */
  stabilityScore: number;
  demoted?: boolean;
}

/**
 * Injected KB accessor — returns the learned `locator_strategies`, already ordered by
 * stability_score DESC (the DB index `idx_strategies_score` guarantees this). Mirrors
 * @shl/classifier's KbDeps thunk so the healer never imports @shl/db: production binds
 * `harvesterClient().query`/`loopClient().query`, tests pass a fake, and with nothing wired the
 * ranking degrades to seed-only. It must NEVER throw — the KB is a best-effort overlay.
 */
export interface StrategyKbDeps {
  strategies?(): Promise<KbStrategy[]>;
}

/** A concrete, ranked candidate locator for a heal to attempt. */
export interface CandidateLocator {
  kind: StrategyKind;
  /** The exact Playwright call, e.g. `getByRole('button', { name: 'Save' })`. */
  expression: string;
  /** The ARIA node this was generated from (carries the MCP `ref` for acting on it). */
  node: AriaNode;
  /** Final ranking score (seed weight + KB boost). Higher sorts first. */
  score: number;
  /** Provenance for the audit trail: which seed kind + which KB strategy (if any) moved it. */
  rationale: {
    seedWeight: number;
    kbMatched: boolean;
    kbStabilityScore?: number;
    kbDemoted?: boolean;
  };
}

/** How much a matched KB strategy can move a candidate. stability_score∈[0,1] → boost∈[-w, +w]. */
const KB_BOOST_WEIGHT = 10;

export interface RankOptions {
  /** Defaults to KB_BOOST_WEIGHT. Calibration knob — passed in, never a hidden constant. */
  kbBoostWeight?: number;
}

/**
 * Rank candidate locators for the given interactive ARIA nodes against the injected KB.
 *
 * @param nodes  interactive ARIA nodes (from McpClient.candidatesFor)
 * @param deps   injected KB accessor (fake in tests; degrades to seed-only when absent/throwing)
 */
export async function rankStrategies(
  nodes: AriaNode[],
  deps: StrategyKbDeps = {},
  options: RankOptions = {},
): Promise<CandidateLocator[]> {
  const kb = await loadStrategies(deps);
  const boostWeight = options.kbBoostWeight ?? KB_BOOST_WEIGHT;

  const candidates: CandidateLocator[] = [];
  for (const node of nodes) {
    for (const draft of generateForNode(node)) {
      const match = bestKbMatch(draft, kb);
      const seedWeight = SEED_WEIGHT[draft.kind];
      const kbBoost = match ? (match.demoted ? -boostWeight : boostWeight * match.stabilityScore) : 0;
      candidates.push({
        kind: draft.kind,
        expression: draft.expression,
        node,
        score: seedWeight + kbBoost,
        rationale: {
          seedWeight,
          kbMatched: match != null,
          kbStabilityScore: match?.stabilityScore,
          kbDemoted: match?.demoted,
        },
      });
    }
  }

  // Highest score first; ties broken by seed weight, then by stable insertion order (document order
  // for nodes, seed order within a node) so the result is deterministic.
  return candidates
    .map((c, i) => ({ c, i }))
    .sort((a, b) => {
      if (b.c.score !== a.c.score) return b.c.score - a.c.score;
      if (b.c.rationale.seedWeight !== a.c.rationale.seedWeight) {
        return b.c.rationale.seedWeight - a.c.rationale.seedWeight;
      }
      return a.i - b.i;
    })
    .map(({ c }) => c);
}

/** Never-throws KB load: a fake/real accessor's failure degrades to seed-only ranking. */
async function loadStrategies(deps: StrategyKbDeps): Promise<KbStrategy[]> {
  if (!deps.strategies) return [];
  try {
    return await deps.strategies();
  } catch {
    return [];
  }
}

interface DraftLocator {
  kind: StrategyKind;
  expression: string;
}

/**
 * Generate the seed candidate locators for one node, in seed-priority order. A node yields multiple
 * drafts (e.g. a named button → getByRole AND getByText) so the KB overlay can re-order across
 * kinds. Only the families the node actually supports are emitted.
 */
export function generateForNode(node: AriaNode): DraftLocator[] {
  const drafts: DraftLocator[] = [];
  const name = node.name?.trim();

  if (node.role && name) {
    drafts.push({ kind: "getByRole", expression: `getByRole('${node.role}', { name: ${q(name)} })` });
  } else if (node.role) {
    drafts.push({ kind: "getByRole", expression: `getByRole('${node.role}')` });
  }

  if (name) {
    // getByLabel suits form controls; getByText suits everything else. Heuristic on role.
    if (isLabelable(node.role)) {
      drafts.push({ kind: "getByLabel", expression: `getByLabel(${q(name)})` });
    } else {
      drafts.push({ kind: "getByText", expression: `getByText(${q(name)})` });
    }
  }

  if (node.testId) {
    drafts.push({ kind: "getByTestId", expression: `getByTestId(${q(node.testId)})` });
  }

  return drafts;
}

/** Roles whose accessible name comes from a <label> — getByLabel is the idiomatic locator. */
function isLabelable(role: string): boolean {
  return role === "textbox" || role === "checkbox" || role === "radio" || role === "combobox" || role === "spinbutton" || role === "slider";
}

/**
 * Find the KB strategy that best applies to a draft. Matching is structural, not string-equal: a KB
 * `pattern` is associated with a {@link StrategyKind} (via {@link patternKind}) and matches any
 * draft of that kind — `data-testid`-family patterns lift every getByTestId, `getByRole(...)`
 * patterns lift every getByRole. Among matches, the strongest non-demoted wins; a demoted match is
 * only returned when no active match exists (so it can still penalise).
 */
function bestKbMatch(draft: DraftLocator, kb: KbStrategy[]): KbStrategy | undefined {
  let active: KbStrategy | undefined;
  let demoted: KbStrategy | undefined;
  for (const s of kb) {
    if (patternKind(s.pattern) !== draft.kind) continue;
    if (s.demoted) {
      if (!demoted) demoted = s;
      continue;
    }
    if (!active || s.stabilityScore > active.stabilityScore) active = s;
  }
  return active ?? demoted;
}

/** Map a KB `pattern` string to the strategy family it governs. */
export function patternKind(pattern: string): StrategyKind | undefined {
  const p = pattern.toLowerCase();
  if (p.includes("getbyrole")) return "getByRole";
  if (p.includes("getbylabel")) return "getByLabel";
  if (p.includes("getbytext")) return "getByText";
  if (p.includes("getbytestid") || p.includes("data-testid") || p.includes("testid")) return "getByTestId";
  if (p.includes("xpath") || p.startsWith("//")) return "xpath";
  if (p.includes("css") || p.startsWith(".") || p.startsWith("#")) return "css";
  return undefined;
}

/** Single-quote a string literal for embedding in a generated Playwright call. */
function q(s: string): string {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
