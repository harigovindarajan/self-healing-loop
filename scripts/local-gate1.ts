// Local GATE 1 — run the labelled corpus through a LOCAL model (LM Studio / any OpenAI-compatible
// server) and enforce the GATE-1 bar: locator-drift precision ≥ 0.90, no bucket's precision < 0.70.
// Adds what you need to COMPARE local models: latency percentiles, per-bucket precision + recall,
// error rate, repeated runs and a side-by-side summary.
//
//   pnpm exec tsx scripts/local-gate1.ts                                   # model = SHL_CLASSIFIER_MODEL
//   pnpm exec tsx scripts/local-gate1.ts --models qwen3.6-35b-a3b,qwen3.8-27b --repeat 5 --out gate1.json
//
// Flags:
//   --models a,b,…   model ids exactly as the server lists them (GET /v1/models); default SHL_CLASSIFIER_MODEL
//   --repeat N       classify every fixture N times per model (default 3) — latency + stability
//   --fixtures DIR   labelled corpus dir (default packages/classifier/test/fixtures/labelled)
//   --no-warmup      skip the untimed warm-up call (it absorbs LM Studio's JIT model load)
//   --out FILE       also write the full results as JSON
//
// Two views are reported per model:
//   - MODEL-ONLY: every fixture goes to the model, bypassing the Stage-1 heuristic floor. This is what
//     differentiates two models, and it is what the gate is enforced on (the seed corpus is mostly
//     above the floor, so the production path alone would barely exercise the model).
//   - PRODUCTION PATH: each recorded call replayed through the real classifyStage2 (heuristic when it
//     clears the floor, else the model's verdict, else the heuristic on a model error). No extra calls.
// The gate also fails when >10% of model calls error (timeouts, unparseable output), since in
// production every error silently degrades to heuristics.
//
// Reads .env. Connection: SHL_LOCAL_BASE_URL (default http://localhost:1234/v1), SHL_LOCAL_TIMEOUT_MS,
// SHL_LOCAL_MAX_TOKENS, SHL_LOCAL_RESPONSE_FORMAT; SHL_SUITE_DIR for the spec + POM pre-load.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BUCKETS, type AgentClient, type Bucket, type FailureBundle } from "@shl/core";
import {
  classifyStage2,
  confusionMatrix,
  formatConfusion,
  gate1Failures,
  type ConfusionResult,
  type LabelledBundle,
  type Prediction,
} from "@shl/classifier";
import {
  createClassifierAgent,
  listLocalModels,
  readLocalEnv,
  resolveLlmConfig,
  type LlmConfig,
} from "@shl/providers";
import { loadEnv } from "./real-suite.js";

loadEnv();

const DEFAULT_FIXTURE_DIR = join(import.meta.dirname, "..", "packages", "classifier", "test", "fixtures", "labelled");
const MAX_ERROR_RATE = 0.1;

interface Fixture {
  name: string;
  trueBucket: Bucket;
  bundle: FailureBundle;
}

interface Call {
  fixture: Fixture;
  run: number;
  ms: number;
  predicted?: Bucket;
  confidence?: number;
  error?: string;
}

interface ModelReport {
  model: string;
  calls: Call[];
  warmupMs?: number;
  latency: { mean: number; p50: number; p95: number; max: number };
  errorRate: number;
  /** Successful calls only; errors lower recall (below) but never touch any bucket's precision. */
  modelOnly: ConfusionResult & { recall: Record<Bucket, number> };
  production: ConfusionResult & { modelCalls: number };
  gate: { passed: boolean; failures: string[] };
}

function loadFixtures(dir: string): Fixture[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const fx = JSON.parse(readFileSync(join(dir, f), "utf8")) as LabelledBundle;
      return { name: f.replace(/\.json$/, ""), trueBucket: fx.trueBucket, bundle: fx.bundle };
    });
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)]!;
}

/** Recall over ALL calls: an errored call never predicted its true bucket, so it counts as a miss. */
function recallOf(calls: Call[]): Record<Bucket, number> {
  return Object.fromEntries(
    BUCKETS.map((b) => {
      const truth = calls.filter((c) => c.fixture.trueBucket === b);
      return [b, truth.length === 0 ? NaN : truth.filter((c) => c.predicted === b).length / truth.length];
    }),
  ) as Record<Bucket, number>;
}

/** An agent that answers with one recorded call, so classifyStage2 can be replayed without the model. */
function replayAgent(call: Call, onInvoke: () => void): AgentClient {
  return {
    async classify() {
      onInvoke();
      if (call.error !== undefined) throw new Error(call.error);
      return {
        verdict: { bucket: call.predicted!, confidence: call.confidence!, evidence: { rule: "replay", hits: [] } },
        model: "replay",
        sessionId: "replay",
      };
    },
    available: () => true,
    close: () => {},
  };
}

const fmt = (n: number) => (Number.isNaN(n) ? "—" : n.toFixed(2));
const ms = (n: number) => (Number.isNaN(n) ? "—" : `${Math.round(n)}ms`);

async function runModel(cfg: LlmConfig, fixtures: Fixture[], repeat: number, warmup: boolean): Promise<ModelReport> {
  const model = cfg.classifier.model;
  const agent = createClassifierAgent(cfg);
  const calls: Call[] = [];
  let warmupMs: number | undefined;

  try {
    if (warmup && fixtures[0]) {
      process.stdout.write(`  warm-up (absorbs JIT model load)… `);
      const t0 = performance.now();
      try {
        await agent.classify(fixtures[0].bundle);
      } catch (e) {
        process.stdout.write(`(errored: ${e instanceof Error ? e.message : e}) `);
      }
      warmupMs = performance.now() - t0;
      console.log(ms(warmupMs));
    }

    for (let run = 1; run <= repeat; run++) {
      for (const fixture of fixtures) {
        const call: Call = { fixture, run, ms: 0 };
        const t0 = performance.now();
        try {
          const r = await agent.classify(fixture.bundle);
          call.predicted = r.verdict.bucket;
          call.confidence = r.verdict.confidence;
        } catch (e) {
          call.error = e instanceof Error ? e.message : String(e);
        }
        call.ms = performance.now() - t0;
        calls.push(call);
        const mark = call.error ? "!" : call.predicted === fixture.trueBucket ? "✓" : "✗";
        const out = call.error
          ? `ERROR ${call.error.slice(0, 80)}`
          : `${call.predicted!.padEnd(15)} conf ${call.confidence!.toFixed(2)}`;
        console.log(`  ${mark} [run ${run}] ${fixture.trueBucket.padEnd(15)} → ${out}  ${ms(call.ms)}`);
      }
    }
  } finally {
    agent.close();
  }

  const lat = calls.map((c) => c.ms).sort((a, b) => a - b);
  const ok = calls.filter((c) => c.predicted !== undefined);
  const errorRate = calls.length === 0 ? 0 : (calls.length - ok.length) / calls.length;
  const modelCm = confusionMatrix(ok.map((c) => ({ trueBucket: c.fixture.trueBucket, predicted: c.predicted! })));

  // PRODUCTION PATH: replay each recorded call through the real classifyStage2.
  let modelCalls = 0;
  const prodPreds: Prediction[] = [];
  for (const c of calls) {
    const res = await classifyStage2(c.fixture.bundle, { agent: replayAgent(c, () => modelCalls++) });
    prodPreds.push({ trueBucket: c.fixture.trueBucket, predicted: res.bucket });
  }

  const failures = gate1Failures(modelCm);
  if (errorRate > MAX_ERROR_RATE)
    failures.push(`error rate ${(errorRate * 100).toFixed(0)}% > ${MAX_ERROR_RATE * 100}%`);
  return {
    model,
    calls,
    warmupMs,
    latency: {
      mean: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : NaN,
      p50: percentile(lat, 50),
      p95: percentile(lat, 95),
      max: lat.at(-1) ?? NaN,
    },
    errorRate,
    modelOnly: { ...modelCm, recall: recallOf(calls) },
    production: { ...confusionMatrix(prodPreds), modelCalls },
    gate: { passed: failures.length === 0, failures },
  };
}

/** Accuracy over ALL calls (errors count as wrong), unlike ConfusionResult.accuracy over successful ones. */
const modelAccuracy = (r: ModelReport) => (r.calls.length ? r.modelOnly.correct / r.calls.length : NaN);

function printReport(r: ModelReport): void {
  console.log(`\n=== LOCAL GATE-1 · ${r.model} · ${r.calls.length} calls ===`);
  console.log(formatConfusion(r.modelOnly));
  console.log("\nper-bucket (model-only):");
  console.log(`  ${"bucket".padEnd(16)} ${"precision".padStart(9)} ${"recall".padStart(7)}`);
  for (const b of BUCKETS)
    console.log(`  ${b.padEnd(16)} ${fmt(r.modelOnly.precision[b]).padStart(9)} ${fmt(r.modelOnly.recall[b]).padStart(7)}`);
  console.log(
    `\nlatency: mean ${ms(r.latency.mean)} · p50 ${ms(r.latency.p50)} · p95 ${ms(r.latency.p95)} · ` +
      `max ${ms(r.latency.max)}${r.warmupMs !== undefined ? ` · warm-up ${ms(r.warmupMs)}` : ""}`,
  );
  console.log(`errors:  ${(r.errorRate * 100).toFixed(0)}% of calls`);
  console.log(
    `production path (classifyStage2): accuracy ${(r.production.accuracy * 100).toFixed(0)}%, ` +
      `${r.production.modelCalls}/${r.calls.length} reached the model`,
  );
  if (r.gate.passed) console.log("✅ GATE 1 PASSED (model-only) — locator-drift precision ≥ 0.90, no bucket < 0.70.");
  else {
    console.log("❌ GATE 1 FAILED (model-only):");
    for (const f of r.gate.failures) console.log(`   - ${f}`);
  }
}

function printComparison(reports: ModelReport[]): void {
  const w = Math.max(14, ...reports.map((r) => r.model.length));
  console.log("\n=== COMPARISON (model-only) ===");
  const cols = ["gate", "acc", "LD prec", "min prec", "p50", "p95", "err%"];
  console.log(`  ${"model".padEnd(w)} ${cols.map((c) => c.padStart(8)).join(" ")}`);
  for (const r of reports) {
    const precs = Object.values(r.modelOnly.precision).filter((p) => !Number.isNaN(p));
    const row = [
      r.gate.passed ? "PASS" : "FAIL",
      fmt(modelAccuracy(r)),
      fmt(r.modelOnly.precision["locator-drift"]),
      fmt(precs.length ? Math.min(...precs) : NaN),
      ms(r.latency.p50),
      ms(r.latency.p95),
      `${(r.errorRate * 100).toFixed(0)}%`,
    ];
    console.log(`  ${r.model.padEnd(w)} ${row.map((c) => c.padStart(8)).join(" ")}`);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      models: { type: "string" },
      repeat: { type: "string", default: "3" },
      fixtures: { type: "string" },
      "no-warmup": { type: "boolean", default: false },
      out: { type: "string" },
    },
  });
  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error(`--repeat must be a positive integer`);

  const conn = readLocalEnv(process.env);
  const base = resolveLlmConfig();
  const models = (values.models ?? base.classifier.model).split(",").map((s) => s.trim()).filter(Boolean);
  const fixtureDir = resolve(values.fixtures ?? DEFAULT_FIXTURE_DIR);
  const fixtures = loadFixtures(fixtureDir);
  if (fixtures.length === 0) throw new Error(`no labelled fixtures in ${fixtureDir}`);

  console.log("config:", {
    baseURL: conn.baseURL,
    models,
    responseFormat: conn.responseFormat,
    maxTokens: conn.maxTokens,
    timeoutMs: conn.timeoutMs,
    suiteRoot: base.classifier.suiteRoot ?? "(unset — no source pre-load)",
    fixtures: `${fixtures.length} in ${fixtureDir}`,
    repeat,
  });

  const served = await listLocalModels();
  const unknown = models.filter((m) => !served.includes(m));
  if (unknown.length > 0) {
    throw new Error(
      `model(s) not listed by ${conn.baseURL}/models: ${unknown.join(", ")}\n` +
        `  server lists: ${served.join(", ") || "(none)"}`,
    );
  }

  const reports: ModelReport[] = [];
  for (const model of models) {
    console.log(`\n→ ${model}: ${fixtures.length} fixtures × ${repeat} runs`);
    const cfg = { ...base, classifier: { ...base.classifier, model } };
    const r = await runModel(cfg, fixtures, repeat, !values["no-warmup"]);
    printReport(r);
    reports.push(r);
  }

  if (reports.length > 1) printComparison(reports);
  if (fixtures.length < 20)
    console.log(
      `\nnote: ${fixtures.length} fixtures is a smoke-level corpus — per-bucket precision rests on very few ` +
        `samples. Grow ${fixtureDir} (or pass --fixtures) before trusting a model choice.`,
    );

  if (values.out) {
    // NaN isn't valid JSON; write it as null. Calls carry the fixture name, not the whole bundle.
    const json = reports.map((r) => ({
      ...r,
      calls: r.calls.map(({ fixture, ...c }) => ({ fixture: fixture.name, trueBucket: fixture.trueBucket, ...c })),
    }));
    writeFileSync(values.out, JSON.stringify(json, (_k, v) => (Number.isNaN(v) ? null : v), 2));
    console.log(`\nwrote ${values.out}`);
  }

  if (reports.some((r) => !r.gate.passed)) process.exit(1);
}

main().catch((e) => {
  console.error("\n❌ Local GATE 1 run failed:");
  console.error(e instanceof Error ? `${e.name}: ${e.message}` : e);
  process.exit(1);
});
