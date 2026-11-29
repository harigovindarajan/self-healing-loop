/**
 * @shl/healer — proposes a fix for a routed failure: drives the Playwright MCP client and
 * edits page objects via ts-morph (pom-editor), then runs the capped SHADOW heal loop.
 *
 * Part 1: the ARIA-snapshot MCP client wrapper + the KB-ranked locator strategies + pom-editor.
 * Part 3 (this step): `heal()` — the SHADOW healer with loop caps (≤3 iterations, ≤20-line diff,
 *   POM-only, 3× isolated rerun) + the Gate-2 masking signal for the Reviewer's guardrail 6.
 */
export const PACKAGE_NAME = "@shl/healer" as const;

export {
  McpClient,
  flatten,
  parseSnapshot,
  type McpTransport,
  type McpClientOptions,
  type McpToolResult,
  type AriaSnapshot,
  type AriaNode,
  type AriaRole,
} from "./mcp-client.js";

export {
  rankStrategies,
  generateForNode,
  patternKind,
  STRATEGY_KINDS,
  type StrategyKind,
  type StrategyKbDeps,
  type KbStrategy,
  type CandidateLocator,
  type RankOptions,
} from "./strategies.js";

export {
  applyLocatorEdit,
  applyTemplateRemap,
  applyTemplateRewrite,
  assertEditablePomPath,
  inMemoryProject,
  unifiedDiff,
  countChangedLines,
  MAX_DIFF_LINES,
  DEFAULT_EDITABLE_LAYER,
  PomEditError,
  type LocatorCandidate,
  type TemplateRemap,
  type TemplateRewrite,
  type EditTarget,
  type AppliedChange,
  type PomEditResult,
  type EditableLayer,
} from "./pom-editor.js";

export {
  domCandidates,
  textCandidates,
  anchoredCandidates,
  parseTextLocator,
  selectorValues,
  LABEL_ANCHORED_SCORE,
  parseHookSelector,
  valueSimilarity,
  tokens,
  MIN_DOM_SIMILARITY,
  SOLE_UNEXPLAINED_SCORE,
  literalValues,
  type DomElement,
  type DomSnapshotDeps,
  type DomCandidate,
  type HookSelector,
} from "./dom-similarity.js";

export {
  heal,
  type CandidateSource,
  resolveHealModel,
  DEFAULT_HEAL_MODEL,
  DEFAULT_HEAL_CAPS,
  type HealCaps,
  type HealInput,
  type HealDeps,
  type HealTarget,
  type HealResult,
  type HealProvenance,
  type HealIteration,
  type HealOutcome,
  type SpecRunner,
  type PatchWriter,
  type RerunRequest,
  type RerunResult,
} from "./heal.js";

// The completion seam is defined in @shl/core and re-exported here for back-compat — consumers that
// import `LlmProvider` from @shl/healer keep working; a concrete impl lives in @shl/providers.
export type { LlmProvider, LlmRequest, LlmResponse } from "@shl/core";
