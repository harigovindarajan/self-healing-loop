/**
 * demo:compound — the COMPOUNDING demo (HANDOFF §4, outer-loop payoff).
 *
 * It replays 20 occurrences of the locator-drift failure class through the REAL classifier pipeline
 * (`classifyStage2` from @shl/classifier) and shows the loop teaching itself:
 *
 *   - EARLY occurrences pay an LLM call. The heuristic is under the floor, the knowledge base has no
 *     promoted rule yet, so the classifier consults the (fake) LLM — costing tokens, returning a
 *     middling confidence.
 *   - Each merged heal is fed back through the MIDDLE LOOP ({@link recordOutcomes}) — the
 *     ground-truth-as-oracle this step builds — which raises the locator strategy's success_rate.
 *   - Once enough merged evidence accumulates, the HARVESTER PROMOTES a locator-drift heuristic into
 *     an active `patterns` rule (here a simulated promotion, fed via the injected KB).
 *   - LATER occurrences match that promoted pattern, clear the heuristic floor, and SKIP THE LLM
 *     ENTIRELY — so LLM-calls and cost-per-heal collapse toward 0 while confidence RISES, and the
 *     winning strategy climbs to rank #1.
 *
 * ── OFFLINE (this script) ──────────────────────────────────────────────────────────────────────
 * Everything here is deterministic and dependency-free: a token-counting FAKE AgentClient, an
 * in-memory FAKE knowledge base, and an in-memory FAKE harvester DB. NO live agent call and NO
 * Postgres — `pnpm demo:compound` runs end-to-end with neither a network nor a database. Early
 * occurrences pay an LLM call via the fake; after the simulated promotion, later occurrences hit the
 * heuristic floor and never touch the fake LLM.
 *
 * ── LIVE (the Mac) ─────────────────────────────────────────────────────────────────────────────
 * The LIVE compounding demo runs on the Mac with the real local classifier (LM Studio) + a real Postgres: swap the
 * fake agent for a real agent client, point the KB/harvester clients at
 * `loopClient()` / `harvesterClient()`, and let the actual weekly Harvester promote the rule. The
 * collapse is then measured against real token spend and a real `patterns` table — same shape, real
 * numbers.
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { Bucket, FailureBundle } from "@shl/core";
import {
  classifyStage2,
  DEFAULT_THRESHOLDS,
  type AgentClient,
  type AgentClassificationResult,
  type Stage2Classification,
  type Stage2Deps,
} from "@shl/classifier";
// The MIDDLE LOOP this step builds — ground-truth-as-oracle feeding outcomes back into the KB.
import {
  recordOutcomes,
  outcomeFromGroundTruth,
  type HarvesterClient,
  type QueryResult,
  type Row,
  type SettledHeal,
} from "@shl/harvester";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── demo parameters (the headline run) ─────────────────────────────────────────────────────────
const CLASSES: Bucket = "locator-drift";
const REPEAT = 20;
// The occurrence at which the simulated Harvester promotes the locator-drift heuristic. Before this
// the KB is empty (LLM pays); from here on the promoted pattern clears the floor (LLM skipped).
const PROMOTE_AFTER = 6;
const FLOOR = DEFAULT_THRESHOLDS.heuristicFloor; // 0.85 — the gate a promotion must clear

// Per-call token costs the fake provider charges, so "cost-in-tokens" is a real measured number.
const PROMPT_TOKENS = 540;
const COMPLETION_TOKENS = 60;

// The strategy whose locators heal this drift — the one the middle loop rewards and the harvester
// eventually promotes. Lives in our fake locator_strategies table.
const WINNING_STRATEGY_ID = "s-getByRole";

/** A deterministic locator-drift FailureBundle for occurrence #n. */
function driftBundle(n: number): FailureBundle {
  return {
    failureId: `fail-drift-${n}`,
    testId: `settings.spec.ts > toggles punctuation`,
    specFile: "settings.spec.ts",
    title: "toggles punctuation",
    status: "failed",
    error: {
      message:
        'locator.click: Timeout 5000ms exceeded.\n  waiting for locator(\'[data-ui-element="testConfig"]\')',
    },
    // The hook the promoted pattern's locatorRegex matches — and what the fake LLM keys on.
    failedLocator: '[data-ui-element="testConfig"]',
    retries: 0,
    consoleErrors: [],
    networkFailures: [],
    artifacts: {},
    createdAt: new Date(0).toISOString(),
  };
}

// ── fake agent (token-counting, deterministic) ───────────────────────────────────────────────────
//
// Always "available" so classifyStage2 takes the agent path WHEN it isn't short-circuited. It echoes
// a locator-drift verdict at confidence 0.86 — just over autoFloor (0.85), so the primary is trusted
// with NO cross-check: exactly ONE call per occurrence the agent is consulted. It COUNTS every call +
// the tokens it would have cost. After the harvester promotes the rule, the classifier never reaches
// this agent — which is the whole point, and the counters prove it (0 calls per occurrence after).
const LLM_CONFIDENCE = 0.86;
interface AgentMetrics {
  calls: number;
  promptTokens: number;
  completionTokens: number;
}
function makeFakeAgent(): { agent: AgentClient; metrics: AgentMetrics } {
  const metrics: AgentMetrics = { calls: 0, promptTokens: 0, completionTokens: 0 };
  const agent: AgentClient = {
    available: () => true,
    async classify(): Promise<AgentClassificationResult> {
      metrics.calls += 1;
      metrics.promptTokens += PROMPT_TOKENS;
      metrics.completionTokens += COMPLETION_TOKENS;
      return {
        model: "fake/fireworks-ai/kimi-k2p6",
        sessionId: `sess-compound-${metrics.calls}`,
        verdict: {
          bucket: "locator-drift",
          confidence: LLM_CONFIDENCE,
          evidence: { rule: "fake-agent", hits: ["data-ui-element drift"] },
        },
      };
    },
  };
  return { agent, metrics };
}

// The heuristic the classifier short-circuits on. The Harvester's outer loop PROMOTES a high-precision
// locator-drift classification into a heuristic rule; we model that promotion by flipping a shared
// flag. Before promotion the heuristic sits UNDER the floor (cold start → the agent pays); after
// promotion it clears the floor, so classifyStage2 short-circuits and never calls the agent.
const PROMOTED_CONFIDENCE = 0.95; // ≥ heuristicFloor (0.85) → short-circuit, agent skipped
function makeHeuristic(state: { promoted: boolean }) {
  return (_b: FailureBundle): {
    bucket: Bucket;
    confidence: number;
    evidence: { rule: string; hits: string[] };
  } => ({
    bucket: "locator-drift",
    confidence: state.promoted ? PROMOTED_CONFIDENCE : 0.55, // 0.55 < 0.85 floor until promoted
    evidence: { rule: state.promoted ? "promoted-pattern" : "weak-heuristic", hits: [] },
  });
}

// ── fake harvester DB (locator_strategies the middle loop scores) ────────────────────────────────
//
// In-memory locator_strategies. The middle loop reads/writes through this exactly as it would the
// harvester-role Pool. We start the winning strategy mid-pack so its CLIMB to rank #1 is visible.
interface StrategyRow {
  strategy_id: string;
  pattern: string;
  stability_score: string;
  success_rate: string;
  demoted: boolean;
}
class FakeHarvesterDb implements HarvesterClient {
  readonly strategies = new Map<string, StrategyRow>([
    // The winning getByRole strategy starts mid-pack; each merged heal (fed back by the middle loop)
    // nudges its stability +0.03, so it CLIMBS past the two incumbents over the early occurrences.
    [WINNING_STRATEGY_ID, { strategy_id: WINNING_STRATEGY_ID, pattern: "getByRole", stability_score: "0.560", success_rate: "0.580", demoted: false }],
    ["s-css", { strategy_id: "s-css", pattern: "css-nth-child", stability_score: "0.700", success_rate: "0.650", demoted: false }],
    ["s-text", { strategy_id: "s-text", pattern: "getByText", stability_score: "0.640", success_rate: "0.620", demoted: false }],
  ]);

  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    // append-only outcome event — record by ignoring (no read side); keeps the middle loop honest.
    if (sql.includes("INSERT INTO heal_outcomes")) return { rows: [] };

    if (sql.includes("SELECT strategy_id") && sql.includes("WHERE strategy_id = $1")) {
      const s = this.strategies.get(String(params[0]));
      return { rows: s ? [s as unknown as Row] : [] };
    }
    // rise (merged) UPDATE: success_rate=$2, stability_score=$3, demoted=false, ... WHERE strategy_id=$1
    if (sql.includes("demoted = false, usage_count")) {
      const s = this.strategies.get(String(params[0]));
      if (s) { s.success_rate = String(params[1]); s.stability_score = String(params[2]); s.demoted = false; }
      return { rows: [] };
    }
    // decay (reverted) UPDATE
    if (sql.includes("demoted = $4, usage_count")) {
      const s = this.strategies.get(String(params[0]));
      if (s) { s.success_rate = String(params[1]); s.stability_score = String(params[2]); s.demoted = Boolean(params[3]); }
      return { rows: [] };
    }
    return { rows: [] };
  }

  /** Rank of a strategy by stability_score among non-demoted rows (1 = healer's first pick). */
  rankOf(strategyId: string): number {
    const live = [...this.strategies.values()]
      .filter((s) => !s.demoted)
      .sort((a, b) => Number(b.stability_score) - Number(a.stability_score));
    const i = live.findIndex((s) => s.strategy_id === strategyId);
    return i < 0 ? live.length + 1 : i + 1;
  }
  stabilityOf(strategyId: string): number {
    return Number(this.strategies.get(strategyId)?.stability_score ?? 0);
  }
}

// ── one measured occurrence ───────────────────────────────────────────────────────────────────
interface Occurrence {
  n: number;
  llmCalls: number; // LLM calls this occurrence paid (0 or 1 here)
  costTokens: number; // prompt+completion tokens this occurrence paid
  confidence: number;
  source: Stage2Classification["source"]; // "heuristic" | "agent"
  heuristicOnly: boolean; // resolved without any LLM call
  strategyRank: number; // winning strategy's rank in the healer index after this occurrence
}

async function runOccurrence(args: {
  n: number;
  agent: AgentClient;
  metrics: AgentMetrics;
  db: FakeHarvesterDb;
  heuristic: Stage2Deps["heuristic"];
}): Promise<Occurrence> {
  const { n, agent, metrics, db, heuristic } = args;

  // Snapshot agent counters so we can attribute calls/tokens to THIS occurrence.
  const before = { calls: metrics.calls, prompt: metrics.promptTokens, completion: metrics.completionTokens };

  const deps: Stage2Deps = { agent, heuristic, thresholds: DEFAULT_THRESHOLDS };

  // Drive the REAL classifier pipeline (Stage-2: heuristic floor → agent) — the same call the live
  // loop makes per failure, not a re-implementation of it.
  const classification = await classifyStage2(driftBundle(n), deps);

  const llmCalls = metrics.calls - before.calls;
  const costTokens =
    metrics.promptTokens - before.prompt + (metrics.completionTokens - before.completion);

  // Whether the occurrence paid an agent call is the ground truth for source: 0 calls ⇒ the promoted
  // pattern (or heuristic) resolved it without the agent; ≥1 call ⇒ the agent decided. Read straight
  // off the agent counters so the label can never drift from what actually happened.
  const source: Stage2Classification["source"] = llmCalls > 0 ? "agent" : "heuristic";
  const heuristicOnly = llmCalls === 0;

  // MIDDLE LOOP: this heal greened the ground-truth-correct test (the drift is genuinely heal-able),
  // so the oracle says "merged" → feed it back and let the winning strategy's score rise.
  const outcome = outcomeFromGroundTruth({ healable: true, groundTruthTestPassed: true });
  const settled: SettledHeal = {
    healId: `heal-${n}`,
    strategyId: WINNING_STRATEGY_ID,
    signature: `sig-drift`,
    outcome,
  };
  await recordOutcomes([settled], { client: db });

  return {
    n,
    llmCalls,
    costTokens,
    confidence: classification.confidence,
    source,
    heuristicOnly,
    strategyRank: db.rankOf(WINNING_STRATEGY_ID),
  };
}

// ── rendering: BEFORE/AFTER table + ASCII line chart ─────────────────────────────────────────────
function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

function fmt(n: number, dp = 2): string {
  return n.toFixed(dp);
}

function renderBeforeAfter(occ: Occurrence[], promoteAfter: number): string {
  const before = occ.filter((o) => o.n <= promoteAfter);
  const after = occ.filter((o) => o.n > promoteAfter);
  const cols = [
    { label: "metric", before: "BEFORE promotion", after: "AFTER promotion" },
    {
      label: "occurrences",
      before: `#1–${promoteAfter} (${before.length})`,
      after: `#${promoteAfter + 1}–${occ.length} (${after.length})`,
    },
    {
      label: "LLM calls / occ",
      before: fmt(mean(before.map((o) => o.llmCalls))),
      after: fmt(mean(after.map((o) => o.llmCalls))),
    },
    {
      label: "cost (tokens) / occ",
      before: fmt(mean(before.map((o) => o.costTokens)), 0),
      after: fmt(mean(after.map((o) => o.costTokens)), 0),
    },
    {
      label: "confidence (avg)",
      before: fmt(mean(before.map((o) => o.confidence))),
      after: fmt(mean(after.map((o) => o.confidence))),
    },
    {
      label: "heuristic-only %",
      before: fmt(100 * mean(before.map((o) => (o.heuristicOnly ? 1 : 0))), 0) + "%",
      after: fmt(100 * mean(after.map((o) => (o.heuristicOnly ? 1 : 0))), 0) + "%",
    },
    {
      label: "winning strategy rank",
      before: `#${Math.round(mean(before.map((o) => o.strategyRank)))}`,
      after: `#${Math.round(mean(after.map((o) => o.strategyRank)))}`,
    },
  ];
  const w0 = Math.max(...cols.map((c) => c.label.length));
  const w1 = Math.max(...cols.map((c) => c.before.length));
  const w2 = Math.max(...cols.map((c) => c.after.length));
  const line = (a: string, b: string, c: string) =>
    `| ${a.padEnd(w0)} | ${b.padEnd(w1)} | ${c.padEnd(w2)} |`;
  const sep = `+-${"-".repeat(w0)}-+-${"-".repeat(w1)}-+-${"-".repeat(w2)}-+`;
  const [head, ...body] = cols;
  return [
    sep,
    line(head!.label, head!.before, head!.after),
    sep,
    ...body.map((c) => line(c.label, c.before, c.after)),
    sep,
  ].join("\n");
}

/**
 * A compact ASCII column chart for one series. The y-axis spans [base, max] over `height` rows —
 * `base` defaults to 0, but for a high-baseline series (confidence sits at 0.86+) a non-zero base
 * makes the RISE visible instead of a wall of full bars. A ↑ under the promotion occurrence marks
 * where the harvester rule takes over.
 */
const LABEL_W = 6; // width of the numeric y-axis label
const GUTTER = `${" ".repeat(LABEL_W)} `; // aligns the x-axis/marker under the bars
function asciiChart(
  title: string,
  values: number[],
  height: number,
  promoteAfter: number,
  base = 0,
): string {
  const max = Math.max(...values, base + 1e-4);
  const span = Math.max(max - base, 1e-4);
  const rows: string[] = [];
  for (let r = height; r >= 1; r--) {
    const threshold = base + (span * r) / height;
    let bars = "";
    for (const v of values) bars += v >= threshold - 1e-9 ? "█" : " ";
    const label = threshold.toFixed(max >= 100 ? 0 : 2).padStart(LABEL_W);
    rows.push(`${label} │${bars}`);
  }
  const axis = `${" ".repeat(LABEL_W)} └${"─".repeat(values.length)}`;
  // x-axis ticks: "1" under the first bar, the total under the last.
  const lastLabel = String(values.length);
  const ticks = `${GUTTER}1${" ".repeat(Math.max(1, values.length - 1 - lastLabel.length))}${lastLabel}`;
  // promotion marker: ↑ sits directly under the last pre-promotion occurrence.
  const marker = `${GUTTER}${" ".repeat(Math.max(0, promoteAfter - 1))}↑ harvester promotes (after occ #${promoteAfter})`;
  return [`  ${title}`, ...rows, axis, ticks, marker].join("\n");
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const scriptRel = resolve(__dirname, "demo-compound.ts");
  console.log("══════════════════════════════════════════════════════════════════════════════");
  console.log("  demo:compound — the compounding loop");
  console.log(`  scenario:  ${REPEAT}× the "${CLASSES}" failure class through the real classifier`);
  console.log("  mode: OFFLINE (fake agent + fake DB; no network, no Postgres)");
  console.log("══════════════════════════════════════════════════════════════════════════════\n");

  const { agent, metrics } = makeFakeAgent();
  const db = new FakeHarvesterDb();
  // The promotion the outer (Harvester) loop performs once enough merged evidence has accrued. Until
  // it fires the heuristic is cold (the agent pays); after it, the promoted heuristic clears the floor.
  const promotion = { promoted: false };
  const heuristic = makeHeuristic(promotion);

  const occurrences: Occurrence[] = [];
  for (let n = 1; n <= REPEAT; n++) {
    // The HARVESTER promotes the locator-drift rule once enough merged heals have accrued
    // (PROMOTE_AFTER). From the next occurrence on, the promoted heuristic clears the floor and the
    // classifier skips the agent entirely.
    if (n === PROMOTE_AFTER + 1 && !promotion.promoted) {
      promotion.promoted = true;
      console.log(
        `  ▸ occurrence #${PROMOTE_AFTER} reached — harvester PROMOTES the locator-drift rule into the ` +
          `heuristic layer.\n    From #${PROMOTE_AFTER + 1} on, the heuristic clears the floor and the ` +
          `classifier skips the agent.\n`,
      );
    }
    occurrences.push(await runOccurrence({ n, agent, metrics, db, heuristic }));
  }

  // ── per-occurrence ledger ──────────────────────────────────────────────────────────────────────
  console.log("=== PER-OCCURRENCE LEDGER ===");
  console.log("  occ  llm  tokens  conf  source     heuristic-only  strat-rank");
  for (const o of occurrences) {
    console.log(
      `  ${String(o.n).padStart(3)}  ${String(o.llmCalls).padStart(3)}  ` +
        `${String(o.costTokens).padStart(6)}  ${fmt(o.confidence)}  ${o.source.padEnd(9)}  ` +
        `${(o.heuristicOnly ? "yes" : "no").padEnd(14)}  #${o.strategyRank}`,
    );
  }

  // ── BEFORE/AFTER table ───────────────────────────────────────────────────────────────────────
  console.log("\n=== BEFORE / AFTER (the compounding payoff) ===");
  console.log(renderBeforeAfter(occurrences, PROMOTE_AFTER));

  // ── ASCII line charts ────────────────────────────────────────────────────────────────────────
  console.log("\n=== ASCII CHARTS (collapse toward 0 after promotion) ===\n");
  console.log(asciiChart("LLM calls per occurrence (→ 0)", occurrences.map((o) => o.llmCalls), 4, PROMOTE_AFTER));
  console.log("");
  console.log(asciiChart("cost (tokens) per occurrence (→ 0)", occurrences.map((o) => o.costTokens), 6, PROMOTE_AFTER));
  console.log("");
  // base 0.80 so the 0.86 → 0.95 rise is a visible step, not a flat wall of full bars.
  console.log(asciiChart("confidence per occurrence (RISES)", occurrences.map((o) => o.confidence), 5, PROMOTE_AFTER, 0.8));

  // ── totals + the headline ──────────────────────────────────────────────────────────────────────
  const totalLlm = occurrences.reduce((a, o) => a + o.llmCalls, 0);
  const totalCost = occurrences.reduce((a, o) => a + o.costTokens, 0);
  const naiveLlm = REPEAT; // what it would cost if EVERY occurrence paid the LLM forever
  const naiveCost = REPEAT * (PROMPT_TOKENS + COMPLETION_TOKENS);
  console.log("\n=== TOTALS ===");
  console.log(
    `  LLM calls:   ${totalLlm} of ${naiveLlm} naive  (${fmt(100 * (1 - totalLlm / naiveLlm), 0)}% avoided)`,
  );
  console.log(
    `  Token cost:  ${totalCost} of ${naiveCost} naive  (${fmt(100 * (1 - totalCost / naiveCost), 0)}% avoided)`,
  );
  console.log(
    `  Winning strategy "${WINNING_STRATEGY_ID}" stability climbed to ${fmt(db.stabilityOf(WINNING_STRATEGY_ID), 3)}, ` +
      `rank #${db.rankOf(WINNING_STRATEGY_ID)} in the healer index.`,
  );
  console.log(
    "\n  The loop compounded: yesterday's heals (fed back via the middle loop) became today's promoted",
  );
  console.log("  heuristic, so per-heal LLM cost collapsed toward 0 while confidence rose.");
  console.log(`\n  (offline demo: ${scriptRel} — the LIVE run uses a real key + Postgres.)`);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
