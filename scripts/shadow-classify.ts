// Shadow classifier: classify EVERY failure in an external suite's Playwright results.json and record
// what the loop WOULD have done, without doing any of it. No heal, no quarantine, no ticket, no PR.
//
//   pnpm exec tsx scripts/shadow-classify.ts [results.json] [flags]
//
//   results.json      default: $SHL_E2E_DIR/test-results/results.json
//   --out FILE        JSONL output, one line per failure (default shadow/shadow-<timestamp>.jsonl)
//   --limit N         classify only the first N failures (a quick look at a big run)
//   --heuristic-only  Stage 1 only: no model calls (and no LM Studio needed)
//   --force-model     also ask the model about failures the heuristics already settle (≥ floor), so
//                     every row carries a heuristic AND a model verdict to compare
//   --db              also upsert each verdict into the KB's `classifications` table (shadow_only=true)
//   --summary-json FILE  also write the run's counts as one JSON object (for CI and dashboards)
//
// Production semantics: the verdict that counts is classifyStage2's, with the heuristic floor, the
// human floor and the heuristic fallback on any model error. Model calls run one at a time, which
// suits a single local GPU. Each JSONL line is written as soon as its failure is classified, so an
// interrupted run keeps what it finished. The kill switch (PLAYWRIGHT_AGENTS_DISABLE) is checked
// before every failure: tripping it mid-run stops cleanly with a partial summary.
//
// Reads .env: SHL_CLASSIFIER_MODEL + SHL_LOCAL_* for the model, SHL_SUITE_DIR / SHL_E2E_DIR for the
// spec + POM pre-load, SHL_LOOP_DATABASE_URL for --db.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BUCKETS, type AgentClient, type Bucket, type FailureBundle } from "@shl/core";
import { classify, classifyStage2, type Classification, type Stage2Classification } from "@shl/classifier";
import { createClassifierAgent, listLocalModels, resolveLlmConfig } from "@shl/providers";
import { classificationRowFrom, loopPersistence, type LoopPersistence } from "@shl/orchestrator";
import { findFailures, toBundle, loadEnv, type Found } from "./real-suite.js";

loadEnv();

const killed = () => !!process.env.PLAYWRIGHT_AGENTS_DISABLE;

/** One model call, as the wrapper agent saw it (classifyStage2 swallows errors, so we record them here). */
interface ModelCall {
  bucket?: Bucket;
  confidence?: number;
  ms: number;
  error?: string;
}

/** One JSONL line. `humanLabel` is left null for a reviewer to fill in (that is how the corpus grows). */
export interface ShadowRow {
  failureId: string;
  testId: string;
  projectName: string | null;
  status: FailureBundle["status"];
  retries: number;
  rerunPassed: boolean;
  failedLocator: string | null;
  error: string;
  heuristic: { bucket: Bucket; confidence: number; rule: string };
  verdict: { bucket: Bucket; confidence: number; source: Stage2Classification["source"]; route: string | null };
  model: ModelCall | null;
  humanLabel: Bucket | null;
}

/** Wrap the real agent so every call's latency, verdict and error are captured. */
function recording(agent: AgentClient, onCall: (c: ModelCall) => void): AgentClient {
  return {
    async classify(bundle) {
      const t0 = performance.now();
      try {
        const r = await agent.classify(bundle);
        onCall({ bucket: r.verdict.bucket, confidence: r.verdict.confidence, ms: performance.now() - t0 });
        return r;
      } catch (e) {
        onCall({ ms: performance.now() - t0, error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    },
    available: () => agent.available(),
    close: () => agent.close(),
  };
}

const ERROR_CHARS = 2000; // the JSONL keeps enough of the error to label by; the bundle has the rest

function toRow(
  f: Found,
  bundle: FailureBundle,
  heur: Classification,
  verdict: Stage2Classification,
  model: ModelCall | null,
): ShadowRow {
  return {
    failureId: bundle.failureId,
    testId: bundle.testId,
    projectName: f.projectName ?? null,
    status: bundle.status,
    retries: bundle.retries,
    rerunPassed: f.rerunPassed,
    failedLocator: bundle.failedLocator ?? null,
    error: bundle.error.message.slice(0, ERROR_CHARS),
    heuristic: { bucket: heur.bucket, confidence: heur.confidence, rule: heur.evidence.rule },
    verdict: {
      bucket: verdict.bucket,
      confidence: verdict.confidence,
      source: verdict.source,
      route: verdict.route ?? null,
    },
    model,
    humanLabel: null,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

const ms = (n: number) => (Number.isNaN(n) ? "—" : `${Math.round(n)}ms`);
const pct = (n: number, d: number) => (d === 0 ? "—" : `${Math.round((100 * n) / d)}%`);

/** The run's counts, as `--summary-json` writes them and the closing line prints them. */
export interface ShadowStats {
  failures: number;
  verdicts: Record<Bucket, number>;
  source: { heuristic: number; model: number };
  humanReview: number;
  modelCalls: number;
  modelErrors: number;
  passedOnRetry: number;
}

export function shadowStats(rows: ShadowRow[]): ShadowStats {
  const count = (pred: (r: ShadowRow) => boolean) => rows.filter(pred).length;
  const calls = rows.flatMap((r) => (r.model ? [r.model] : []));
  return {
    failures: rows.length,
    verdicts: Object.fromEntries(BUCKETS.map((b) => [b, count((r) => r.verdict.bucket === b)])) as Record<Bucket, number>,
    source: { heuristic: count((r) => r.verdict.source === "heuristic"), model: count((r) => r.verdict.source === "agent") },
    humanReview: count((r) => r.verdict.route === "human"),
    modelCalls: calls.length,
    modelErrors: calls.filter((c) => c.error).length,
    passedOnRetry: count((r) => r.rerunPassed),
  };
}

/** One greppable line that ends every run, e.g. `SHADOW 4 failures | locator-drift 1 | timing-flake 1 | human 0 | model errors 0/0`. */
export function summaryLine(s: ShadowStats): string {
  const buckets = BUCKETS.filter((b) => s.verdicts[b] > 0).map((b) => `${b} ${s.verdicts[b]}`);
  return ["SHADOW " + `${s.failures} failures`, ...buckets, `human ${s.humanReview}`, `model errors ${s.modelErrors}/${s.modelCalls}`].join(" | ");
}

export function summarize(rows: ShadowRow[]): string {
  const lines: string[] = [];
  const count = (pred: (r: ShadowRow) => boolean) => rows.filter(pred).length;

  lines.push(`failures classified: ${rows.length}`);
  lines.push("\nverdicts (what the loop would do):");
  for (const b of BUCKETS) {
    const n = count((r) => r.verdict.bucket === b);
    if (n) lines.push(`  ${b.padEnd(16)} ${String(n).padStart(5)}  ${pct(n, rows.length).padStart(4)}`);
  }
  const human = count((r) => r.verdict.route === "human");
  lines.push(
    `\nsource: heuristic ${count((r) => r.verdict.source === "heuristic")} · model ${count((r) => r.verdict.source === "agent")}` +
      ` · flagged for human review ${human}`,
  );

  const calls = rows.flatMap((r) => (r.model ? [r.model] : []));
  if (calls.length > 0) {
    const errors = calls.filter((c) => c.error).length;
    const lat = calls.map((c) => c.ms).sort((a, b) => a - b);
    lines.push(
      `model calls: ${calls.length} · errors ${errors} (${pct(errors, calls.length)}, each fell back to the heuristic)` +
        ` · p50 ${ms(percentile(lat, 50))} · p95 ${ms(percentile(lat, 95))} · max ${ms(lat.at(-1) ?? NaN)}`,
    );
    const both = rows.filter((r) => r.model?.bucket !== undefined);
    const agree = both.filter((r) => r.model!.bucket === r.heuristic.bucket).length;
    lines.push(`model vs heuristic: agree on ${agree}/${both.length} (${pct(agree, both.length)})`);
    const disagreements = both.filter((r) => r.model!.bucket !== r.heuristic.bucket);
    if (disagreements.length > 0) {
      lines.push("  disagreements (heuristic → model):");
      const pairs = new Map<string, number>();
      for (const r of disagreements) {
        const k = `${r.heuristic.bucket} → ${r.model!.bucket}`;
        pairs.set(k, (pairs.get(k) ?? 0) + 1);
      }
      for (const [k, n] of [...pairs].sort((a, b) => b[1] - a[1])) lines.push(`    ${String(n).padStart(4)}  ${k}`);
    }
  }
  const flaky = count((r) => r.rerunPassed);
  if (flaky) lines.push(`passed on retry (Playwright "flaky"): ${flaky}`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      limit: { type: "string" },
      "heuristic-only": { type: "boolean", default: false },
      "force-model": { type: "boolean", default: false },
      db: { type: "boolean", default: false },
      "summary-json": { type: "string" },
    },
  });
  const heuristicOnly = values["heuristic-only"];
  if (heuristicOnly && values["force-model"]) throw new Error("--heuristic-only and --force-model contradict each other");
  const limit = values.limit === undefined ? Infinity : Number(values.limit);
  if (!(limit > 0) || (limit !== Infinity && !Number.isInteger(limit))) throw new Error("--limit must be a positive integer");

  const e2e = process.env.SHL_E2E_DIR;
  const resultsPath = resolve(positionals[0] ?? (e2e ? join(e2e, "test-results", "results.json") : ""));
  if (!positionals[0] && !e2e) throw new Error("pass a results.json path, or set SHL_E2E_DIR");
  const outPath = resolve(
    values.out ?? join(import.meta.dirname, "..", "shadow", `shadow-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`),
  );

  if (killed()) {
    console.error("kill switch set (PLAYWRIGHT_AGENTS_DISABLE) — nothing classified.");
    process.exit(2);
  }

  const found = findFailures(JSON.parse(readFileSync(resultsPath, "utf8"))).slice(0, limit);
  const llm = resolveLlmConfig();
  console.log("shadow run:", {
    report: resultsPath,
    failures: found.length,
    mode: heuristicOnly ? "heuristic only" : values["force-model"] ? "model on every failure" : "production (floor 0.85)",
    model: heuristicOnly ? "(none)" : `local/${llm.classifier.model}`,
    suiteRoot: llm.classifier.suiteRoot ?? "(unset — no source pre-load)",
    out: outPath,
    db: values.db,
  });
  if (found.length === 0) {
    console.log("\nno failures in the report — nothing to classify.");
    return;
  }

  let agent: AgentClient | undefined;
  if (!heuristicOnly) {
    // Preflight once: a down server or a mistyped model should stop here, not silently turn every
    // classification into a heuristic fallback.
    const served = await listLocalModels();
    if (!served.includes(llm.classifier.model)) {
      throw new Error(
        `SHL_CLASSIFIER_MODEL=${llm.classifier.model} is not listed by the local server.\n  server lists: ${served.join(", ") || "(none)"}`,
      );
    }
    agent = createClassifierAgent(llm);
  }

  let persistence: LoopPersistence | undefined;
  let closeDb: (() => Promise<void>) | undefined;
  if (values.db) {
    const db = await import("@shl/db");
    persistence = loopPersistence(async () => db.loopClient());
    closeDb = db.closeAll;
  }

  mkdirSync(dirname(outPath), { recursive: true });
  const rows: ShadowRow[] = [];
  const t0 = performance.now();
  try {
    for (const [i, f] of found.entries()) {
      if (killed()) {
        console.error(`\nkill switch tripped — stopped after ${rows.length}/${found.length} failures.`);
        process.exitCode = 2;
        break;
      }
      const bundle = toBundle(f, { suiteDir: dirname(dirname(resultsPath)), baseURL: process.env.SHL_BASE_URL ?? "https://monkeytype.com" });
      const heur = classify(bundle); // once: injected below, and recorded in the row
      let model: ModelCall | null = null;
      const recorder = agent && recording(agent, (c) => (model = c));
      const verdict = await classifyStage2(bundle, { agent: recorder, heuristic: () => heur });
      if (values["force-model"] && model === null && recorder) {
        await recorder.classify(bundle).catch(() => {}); // the error is already recorded in `model`
      }

      const row = toRow(f, bundle, heur, verdict, model);
      rows.push(row);
      appendFileSync(outPath, `${JSON.stringify(row)}\n`);
      if (persistence) {
        await persistence.saveClassification(classificationRowFrom(bundle.failureId, bundle.testId, verdict));
      }

      const m = row.model as ModelCall | null;
      const modelNote = m ? (m.error ? `  model ERROR ${m.error.slice(0, 60)}` : `  model ${m.bucket} ${ms(m.ms)}`) : "";
      console.log(
        `  [${String(i + 1).padStart(String(found.length).length)}/${found.length}] ` +
          `${row.verdict.bucket.padEnd(15)} ${row.verdict.confidence.toFixed(2)} ${row.verdict.source.padEnd(9)}` +
          ` ${row.testId.slice(0, 70)}${modelNote}`,
      );
    }
  } finally {
    agent?.close();
    await closeDb?.();
  }

  console.log(`\n=== SHADOW SUMMARY (${((performance.now() - t0) / 1000).toFixed(1)}s) ===`);
  console.log(summarize(rows));
  console.log(`\nwrote ${rows.length} rows to ${outPath}${values.db ? " and the classifications table" : ""}`);
  console.log("label a row by setting its humanLabel to the true bucket; labelled rows can seed the GATE 1 corpus.");
  const stats = shadowStats(rows);
  if (values["summary-json"]) {
    const jsonPath = resolve(values["summary-json"]);
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, `${JSON.stringify({ ...stats, complete: rows.length === found.length, out: outPath }, null, 2)}\n`);
    console.log(`wrote the summary to ${jsonPath}`);
  }
  console.log(`\n${summaryLine(stats)}`);
}

// Run only when executed directly, so tests can import summarize() without starting a run.
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  main().catch((e) => {
    console.error("\n❌ shadow run failed:");
    console.error(e instanceof Error ? `${e.name}: ${e.message}` : e);
    process.exit(1);
  });
}
