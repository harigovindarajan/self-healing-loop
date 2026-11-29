// Real-suite bridge (Approach A, front half): read an EXTERNAL Playwright suite's standard
// JSON report, turn the failed test into a FailureBundle, and run it through the real classifier
// (stage-1 heuristics + stage-2 LLM). No dependency is added to the target suite — the framework
// reaches OUT to consume its output. This is the "decouple the sandbox" path: the loop no longer
// needs apps/sandbox to ingest a failure.
//
//   pnpm exec tsx scripts/bridge-real-suite.ts <path-to/results.json>
//
// Defaults to the playwright-e2e repo's results.json next door.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { classify, classifyStage2 } from "@shl/classifier";
import { createClassifierAgent, resolveLlmConfig } from "@shl/providers";
import { findFailure, toBundle, loadEnv } from "./real-suite.js";

loadEnv(); // populate process.env from .env before any config/env is read

// Default: the sibling suite's report, the same suite root heal-real-suite.ts uses.
const SUITE = process.env.SHL_SUITE_DIR ?? process.env.SHL_E2E_DIR ?? resolve(import.meta.dirname, "../../monkeytype-e2e");
const RESULTS = process.argv[2] ?? join(SUITE, "test-results/results.json");

async function main(): Promise<void> {
  const f = findFailure(JSON.parse(readFileSync(RESULTS, "utf8")));
  if (!f) {
    console.error("No failed test found in", RESULTS);
    process.exit(1);
  }
  // The report sits at <suite>/test-results/results.json; trace paths in it are relative to <suite>.
  const bundle = toBundle(f, { suiteDir: dirname(dirname(resolve(RESULTS))), baseURL: process.env.SHL_BASE_URL ?? "https://monkeytype.com" });

  console.log("── FailureBundle (from playwright-e2e) ─────────────────────────");
  console.log("  test:         ", bundle.testId);
  console.log("  status:       ", bundle.status);
  console.log("  failedLocator:", bundle.failedLocator ?? "(none extracted)");
  console.log("  trace:        ", bundle.artifacts.trace ? "present" : "none");
  console.log("  error:        ", bundle.error.message.split("\n")[0]);

  const h = classify(bundle);
  console.log("\n── Stage 1 (heuristics, no LLM) ───────────────────────────────");
  console.log(`  bucket=${h.bucket}  confidence=${h.confidence}  rule=${h.evidence.rule}`);

  const llm = resolveLlmConfig();
  const agentEnabled = !!process.env.SHL_AGENT_ENABLED;
  console.log("\n── Stage 2 (Agent) ───────────────────────────────────────────");
  console.log(
    `  Agent enabled: ${agentEnabled}  (local model=${llm.classifier.model})`,
  );
  if (agentEnabled) {
    const agent = createClassifierAgent(llm);
    const s2 = await classifyStage2(bundle, { agent });
    console.log(`  bucket=${s2.bucket}  confidence=${s2.confidence}  source=${s2.source}`);
    console.log(`  model=${s2.provenance.model}`);
    console.log(`  evidence: ${s2.evidence.rule} — ${(s2.evidence.hits ?? []).join("; ")}`);
    console.log(
      `\n  VERDICT: ${s2.bucket} ${s2.bucket === "locator-drift" ? "→ route to Healer ✅" : "→ NOT healed"}`,
    );
    agent.close();
  } else {
    console.log(`  (agent off) heuristic verdict stands: ${h.bucket}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
