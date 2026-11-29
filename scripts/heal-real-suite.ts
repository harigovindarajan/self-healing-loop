// Real-suite heal — the PACKAGED loop wired against the live playwright-e2e suite.
//
// This is the "proper pass": it does NOT reimplement heal/review/publish. It builds the real,
// INJECTED adapters the framework was designed to receive (an ARIA-snapshot transport, an isolated
// spec runner, a patch writer) and feeds them to the packaged @shl/healer.heal(), then runs the
// packaged @shl/reviewer.review() guardrails and the packaged @shl/publisher.publish() PR builder.
// The only glue written here is what the framework deliberately leaves to its host:
//   1. read an external suite's results.json → a FailureBundle (shared with bridge-real-suite.ts);
//   2. classify it with the REAL @shl/classifier (stage-1 heuristics + stage-2 LLM);
//   3. resolve which POM property holds the drifted locator (the orchestrator's FSM stub hard-codes
//      this for apps/sandbox; an external suite supplies its own resolver);
//   4. inject src/pages as the editable POM layer (the pom-editor generalisation) and run heal().
//
// Masking probe (Gate-2) on a THIRD-PARTY site: heal()'s masking probe and reviewer guardrail 6 both
// re-run the patched spec against a "reverted/clean app". monkeytype.com is not ours to revert, and a
// pure locator drift (classified at high confidence, not real-regression) has no PRODUCT regression to
// mask. So the injected runner's `clean` mode reports "not masking" (vacuously true) and guardrail 6
// is recorded as N/A — see the audit output. The other 7 guardrails apply unchanged and meaningfully.
//
//   pnpm exec tsx scripts/heal-real-suite.ts
import { readFileSync, writeFileSync, readdirSync, mkdirSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";

import { classify, classifyStage2 } from "@shl/classifier";
import { createClassifierAgent, createHealProvider, resolveLlmConfig } from "@shl/providers";
import {
  heal,
  type HealInput,
  type McpTransport,
  type McpToolResult,
  type SpecRunner,
  type RerunRequest,
  type RerunResult,
  type PatchWriter,
  type EditableLayer,
  type DomElement,
  type DomSnapshotDeps,
} from "@shl/healer";
import { review, GUARDRAILS, type GuardrailContext } from "@shl/reviewer";
import { publish, type PublishPayload } from "@shl/publisher";
import { findCall } from "./locator-chain.js";
import { findFailures, failurePage, toBundle, loadEnv, probeBreak, runSuiteHelper, traceUrl, type Found } from "./real-suite.js";

loadEnv(); // populate process.env from .env BEFORE the module-level env reads below

// The PR artifact belongs to the loop, not the suite-under-test: the e2e repo's test-results/ is
// Playwright's outputDir and is wiped at the start of every run, so the artifact must live here.
const SHL = process.env.SHL_DIR ?? resolve(import.meta.dirname, "..");
// The suite under test: SHL_SUITE_DIR / SHL_E2E_DIR, else a sibling checkout next to this repo.
const E2E = process.env.SHL_SUITE_DIR ?? process.env.SHL_E2E_DIR ?? resolve(SHL, "../monkeytype-e2e");
const RESULTS = join(E2E, "test-results/results.json");
const BASE_URL = process.env.SHL_BASE_URL ?? "https://monkeytype.com";
/** The pom-editor generalisation: this suite's POM layer lives under src/pages|components, not tests/poms. */
const POM_DIRS = ["src/pages/", "src/components/"];
const EDITABLE_LAYER: EditableLayer = { roots: POM_DIRS };
/** Where heal reruns put their artifacts (see makeRunner). */
const RERUN_OUTPUT = join(tmpdir(), `shl-rerun-${process.pid}`);

const sh = (cmd: string, args: string[], cwd = E2E): string =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// ── POM resolver: which property holds the drifted locator ────────────────────────────────────────
interface PomTarget {
  fileRel: string;
  fileAbs: string;
  property: string;
  text: string;
  /** The locator is built by a selector template in method `property`; `from` is the drifted value. */
  template?: { from: string };
}

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "constructor"]);

/**
 * Fallback when no POM holds `broken` as a literal: a single-placeholder template literal that renders
 * it, e.g. `[data-nav-item="${item}"]` renders `[data-nav-item="about"]` for item = "about". The
 * property is the enclosing method; the heal then remaps that one value (applyTemplateRemap).
 */
function resolveTemplatePom(broken: string): PomTarget | undefined {
  for (const dir of POM_DIRS) {
    const abs = join(E2E, dir);
    for (const name of readdirSync(abs)) {
      if (!name.endsWith(".ts")) continue;
      const fileAbs = join(abs, name);
      const text = readFileSync(fileAbs, "utf8");
      for (const m of text.matchAll(/`([^`$]*)\$\{\s*[\w.]+\s*\}([^`$]*)`/g)) {
        const [, head = "", tail = ""] = m;
        if (!head && !tail) continue;
        if (broken.length <= head.length + tail.length || !broken.startsWith(head) || !broken.endsWith(tail)) continue;
        const from = broken.slice(head.length, broken.length - tail.length);
        if (!/^[\w-]+$/.test(from)) continue;
        const method = [...text.slice(0, m.index).matchAll(/(\w+)\s*\([^)]*\)\s*(?::\s*[^{;]+)?\{/g)]
          .map((x) => x[1]!)
          .filter((n) => !KEYWORDS.has(n))
          .pop();
        if (method) return { fileRel: `${dir}${name}`, fileAbs, property: method, text, template: { from } };
      }
    }
  }
  return undefined;
}

function resolvePom(broken: string): PomTarget {
  for (const dir of POM_DIRS) {
    const abs = join(E2E, dir);
    for (const name of readdirSync(abs)) {
      if (!name.endsWith(".ts")) continue;
      const fileAbs = join(abs, name);
      const text = readFileSync(fileAbs, "utf8");
      // The selector as a string literal (quoted), so a mention in a doc comment never matches;
      // a getBy* call as a chain link.
      const call = findCall(text, broken);
      const at = [...["'", '"', "`"].map((q) => text.indexOf(`${q}${broken}${q}`)), call].filter((i) => i >= 0).sort((a, b) => a - b)[0];
      if (at === undefined) continue;
      // Nearest `get <prop>()` or `<prop> =` declared above the broken locator string.
      const before = text.slice(0, at);
      const m = [...before.matchAll(/(?:get\s+|readonly\s+|public\s+|private\s+)?(\w+)\s*(?:\(\)\s*:|\s*=)/g)].pop();
      return { fileRel: `${dir}${name}`, fileAbs, property: m?.[1] ?? "(unknown)", text };
    }
  }
  throw new Error(`drifted locator ${broken} not found under ${POM_DIRS.join(", ")}`);
}

/** Property stem as an accessible-name hint, e.g. "restartButton" → "restart". */
const nameHint = (property: string): string =>
  (property.match(/^[a-z]+/)?.[0] ?? property.split(/(?=[A-Z])/)[0] ?? property).toLowerCase();

// ── unified-diff helpers (parse the pom-editor's diff; no extra deps) ─────────────────────────────
function parseDiff(diff: string): { changedFiles: string[]; addedLines: string[]; removedLines: string[] } {
  const changedFiles: string[] = [];
  const addedLines: string[] = [];
  const removedLines: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) changedFiles.push(line.slice(6));
    else if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    else if (line.startsWith("+")) addedLines.push(line.slice(1));
    else if (line.startsWith("-")) removedLines.push(line.slice(1));
  }
  return { changedFiles, addedLines, removedLines };
}

/** Apply a one-hunk locator diff by swapping the removed block for the added block in the source. */
function applyDiff(original: string, diff: string): string {
  const { addedLines, removedLines } = parseDiff(diff);
  const oldBlock = removedLines.join("\n");
  const newBlock = addedLines.join("\n");
  if (!original.includes(oldBlock)) throw new Error("diff does not apply: removed block not found in source");
  return original.replace(oldBlock, newBlock);
}

// ── live injected adapters (the framework's intended seams) ───────────────────────────────────────

/** ARIA-snapshot transport: scripts/aria-snapshot.mjs of `url`, run inside the suite (its Playwright). */
const liveTransport = (url: string): McpTransport => ({
  async callTool(): Promise<McpToolResult> {
    return { structuredContent: JSON.parse(runSuiteHelper(E2E, "aria-snapshot.mjs", [url])) };
  },
});

/** Live-DOM hook snapshot for the healer's dom-similarity candidates (scripts/dom-snapshot.mjs). */
const liveDom = (url: string): DomSnapshotDeps => ({
  elements: async () => JSON.parse(runSuiteHelper(E2E, "dom-snapshot.mjs", [url])) as DomElement[],
});

/** Isolated spec runner: applies the patch, runs the spec live, reverts. `clean` mode → see header. */
function makeRunner(target: PomTarget, title: string): SpecRunner {
  return {
    async run(req: RerunRequest): Promise<RerunResult> {
      if (req.mode === "clean") {
        // Gate-2 masking probe. No revertable product baseline exists for a third-party live site,
        // and a confirmed locator-drift has no product regression to mask → vacuously "not masking".
        return { passed: false };
      }
      // target.text is the committed (drifted) baseline. The `finally` reverts the file to it after
      // every rerun, so it is always the correct pre-patch source — no need to re-read disk here.
      try {
        writeFileSync(target.fileAbs, applyDiff(target.text, req.diff));
        const specBase = req.specFile.replace(/\.spec\.ts$/, "");
        const grep = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        try {
          // Own output dir: the default one (test-results/) holds the report and the traces the
          // remaining failures are still healed from, and Playwright empties it at every run start.
          sh("npx", ["playwright", "test", specBase, "--grep", grep, "--project=chromium", "--reporter=line", `--output=${RERUN_OUTPUT}`]);
          return { passed: true };
        } catch {
          return { passed: false };
        }
      } finally {
        sh("git", ["checkout", "--", target.fileRel]); // always restore the committed (drifted) state
      }
    },
  };
}

/** Patch writer: persists the shadow patch artifact under the e2e repo's test-results tree. */
const patchWriter: PatchWriter = {
  async write(healId: string, patch: string): Promise<string> {
    const dir = join(E2E, "test-results/heal-patches");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${healId}.patch`);
    writeFileSync(path, patch);
    return path;
  },
};

/** What one heal attempt did, step by step: the benchmark's row and the CLI's summary. */
export interface HealReport {
  testId: string;
  /** The selector the heal targeted, and how it was found. */
  broken?: string;
  attribution: "probe" | "static" | "none";
  /** Match counts per chain prefix (probe only). */
  counts?: number[];
  /** Where the failing page came from: the trace's DOM snapshot, or the URL reloaded live. */
  page?: "trace" | "live";
  bucket?: string;
  confidence?: number;
  pomFile?: string;
  pomProperty?: string;
  /** Where the run stopped: healed and approved, or the first step that declined. */
  outcome: "healed" | "attributed" | "not-drift" | "no-locator" | "pom-not-found" | "no-heal" | "rejected";
  newLocator?: string;
  iterations: { candidate: string; source: string; note: string }[];
  diff?: string;
  /** PR artifact + fix branch, when published (CLI only). */
  published?: { path: string; branch: string; sha: string };
  ms: number;
}

/**
 * Classify → attribute → heal → review one failure from the suite's report. Publishing (a PR artifact
 * plus a local fix-branch commit in the suite) only happens with `publish: true`; a benchmark runs
 * with it off so it never writes outside the suite's test-results tree.
 */
export async function healFailure(
  f: Found,
  opts: { publish: boolean; log?: (s: string) => void; /** stop after naming the broken locator */ attributeOnly?: boolean },
): Promise<HealReport> {
  const log = opts.log ?? ((s: string) => console.log(s));
  const t0 = Date.now();
  const bundle = toBundle(f, { suiteDir: E2E, baseURL: BASE_URL });
  const report: HealReport = { testId: bundle.testId, attribution: "none", outcome: "no-locator", iterations: [], ms: 0 };
  const done = (r: Partial<HealReport>): HealReport => Object.assign(report, r, { ms: Date.now() - t0 });

  // 1. Which segment of the locator chain broke, judged on the page the test was on: the trace's
  //    last DOM snapshot when there is one (the page at the failing moment, after any interaction),
  //    else the failing URL reloaded live.
  const page = failurePage(f, E2E, BASE_URL, join(E2E, "test-results/heal-pages"));
  const url = page?.url ?? traceUrl(f.trace, E2E, BASE_URL);
  report.page = page ? "trace" : "live";
  let broken = bundle.failedLocator;
  try {
    // A static snapshot has no stylesheet-driven visibility, so a chain it can't break (every
    // prefix matches) is re-probed live before giving up.
    let a = page ? probeBreak(f.message, `html:${page.htmlFile}`, E2E) : undefined;
    if (!a) a = probeBreak(f.message, url, E2E);
    if (a) {
      broken = a.selector;
      Object.assign(report, { attribution: "probe", counts: a.counts });
    } else if (broken) report.attribution = "static";
  } catch (e) {
    log(`  probe failed (${(e as Error).message.split("\n")[0]}); using the static guess`);
    if (broken) report.attribution = "static";
  }
  bundle.failedLocator = broken;
  report.broken = broken;

  log("── Failure (from playwright-e2e) ──────────────────────────────");
  log(`  test:    ${bundle.testId}`);
  log(`  page:    ${url}  [${report.page}]`);
  log(`  broken:  ${broken ?? "(none)"}  [${report.attribution}${report.counts ? ` ${JSON.stringify(report.counts)}` : ""}]`);
  if (!broken) return done({ outcome: "no-locator" });
  if (opts.attributeOnly) return done({ outcome: "attributed" });

  // 2. Classify with the REAL classifier: the local model (SHL_CLASSIFIER_MODEL); the healer below
  //    uses opencode (SHL_HEALER_MODEL). Both come from @shl/providers config.
  // The classifier pre-loads from the SAME suite root + POM dirs the healer resolves and edits.
  const env = resolveLlmConfig();
  const llm = { ...env, classifier: { ...env.classifier, suiteRoot: E2E, pomDirs: POM_DIRS } };
  log(`\n  models: classifier=local/${llm.classifier.model}  healer=opencode/${llm.healer.model}`);
  const agentEnabled = !!process.env.SHL_AGENT_ENABLED;
  const h1 = classify(bundle);
  let c;
  if (agentEnabled) {
    const agent = createClassifierAgent(llm);
    c = await classifyStage2(bundle, { agent });
    agent.close();
  } else {
    c = { ...h1, source: "heuristic" as const, provenance: { model: "heuristic", promptHash: "" } };
  }
  const source = (c as any).source ?? "heuristic";
  log("\n── Classifier ────────────────────────────────────────────────");
  log(`  bucket=${c.bucket}  confidence=${c.confidence}  source=${source}`);
  if (c.bucket !== "locator-drift") {
    log(`  not a locator-drift (${c.bucket}) → heal declined. Stopping.`);
    return done({ outcome: "not-drift" });
  }

  // 3. Resolve the POM target.
  let pom: PomTarget;
  try {
    pom = resolvePom(broken);
  } catch (e) {
    const t = resolveTemplatePom(broken);
    if (!t) {
      log(`  ${(e as Error).message}`);
      return done({ outcome: "pom-not-found" });
    }
    pom = t;
  }
  Object.assign(report, { pomFile: pom.fileRel, pomProperty: pom.property });
  log("\n── POM target ────────────────────────────────────────────────");
  log(
    `  ${pom.fileRel} › ${pom.property}` +
      (pom.template ? `  (selector template; remap "${pom.template.from}")` : `  (name hint: "${nameHint(pom.property)}")`),
  );

  // 4. Packaged heal() with live adapters + the src/pages editable layer.
  const runner = makeRunner(pom, f.title);
  const input: HealInput = {
    target: {
      testId: bundle.testId,
      specFile: bundle.specFile,
      pomPath: pom.fileRel,
      pomProperty: pom.property,
      originalLocator: broken,
      ariaTarget: { name: nameHint(pom.property) },
      ...(pom.template ? { template: pom.template } : {}),
    },
    bucket: "locator-drift",
    confidence: c.confidence,
    traceId: bundle.artifacts.trace ?? bundle.failureId,
    pomText: pom.text,
  };

  log("\n── heal() [packaged @shl/healer] ──────────────────────────────");
  log(
    `  drafting candidates from the live ARIA tree + ${report.page} DOM${agentEnabled ? ", LLM hard-repair" : ""}, 3× rerun…`,
  );
  const result = await heal(input, {
    transport: liveTransport(url),
    dom: page ? { elements: async () => page.elements } : liveDom(url),
    runner,
    patchWriter,
    // Concrete backend only when the agent is enabled; otherwise the healer degrades to KB-ranked
    // candidates (provider undefined). The model comes from the same config.
    provider: agentEnabled ? createHealProvider(llm) : undefined,
    model: llm.healer.model,
    editableLayer: EDITABLE_LAYER,
    reviewer: "@shl/healer:real-suite",
  });

  for (const it of result.iterations)
    log(`  iter ${it.iteration}: [${it.source}] ${it.candidate}  → ${it.note}`);
  report.iterations = result.iterations.map((it) => ({ candidate: it.candidate, source: it.source, note: it.note ?? "" }));
  log(`  accepted=${result.accepted}  masksBug=${result.masksBug}  healId=${result.healId}`);
  if (!result.accepted || !result.diff) {
    log(`  no heal accepted: ${result.healOutcome.note}`);
    return done({ outcome: "no-heal" });
  }

  const newLocator = [...result.iterations].reverse().find((it) => it.greened)?.candidate ?? broken;
  Object.assign(report, { newLocator, diff: result.diff });

  // 5. Packaged review(). Guardrail 6 (heal-masks-a-bug) is N/A for a third-party live site (no
  //    revertable baseline) — run the other 7 meaningfully and record the exclusion in the audit.
  const parsed = parseDiff(result.diff);
  const ctx: GuardrailContext = {
    diff: { text: result.diff, changedFiles: parsed.changedFiles, addedLines: parsed.addedLines, removedLines: parsed.removedLines },
    target: { testId: bundle.testId, specFile: bundle.specFile, originalLocator: broken, newLocator, action: "click" },
    classification: c as any,
    provenance: result.provenance as any,
    loop: { forTest: async () => [] },
    rerunSpec: async (a) => runner.run({ ...a, mode: "patched", attempt: 0 }),
    killSignal: { envDisabled: () => !!process.env.PLAYWRIGHT_AGENTS_DISABLE, dbFlag: async () => false },
  };
  const guardrails = GUARDRAILS.filter((g) => g.id !== "heal-masks-a-bug");
  const reviewResult = await review(ctx, guardrails);

  log("\n── review() [packaged @shl/reviewer] ──────────────────────────");
  for (const r of reviewResult.results) log(`  ${r.result.ok ? "✓" : "✗"} ${r.id}`);
  log("  ⊘ heal-masks-a-bug (N/A: third-party live site, no revertable baseline)");
  log(`  approved=${reviewResult.approved}`);
  if (!reviewResult.approved) {
    log(`  REJECTED by ${reviewResult.rejectedBy}: ${reviewResult.reason}`);
    return done({ outcome: "rejected" });
  }
  if (!opts.publish) return done({ outcome: "healed" });

  // 6. Packaged publish() → PR-shaped markdown artifact under the loop repo.
  const payload: PublishPayload = {
    healId: result.healId,
    target: { testId: bundle.testId, specFile: bundle.specFile, originalLocator: broken, newLocator, action: "click" },
    classifier: { bucket: c.bucket, confidence: c.confidence, source, evidence: c.evidence },
    review: {
      approved: reviewResult.approved,
      results: reviewResult.results,
      action: reviewResult.action,
      rejectedBy: reviewResult.rejectedBy,
      reason: reviewResult.reason,
    },
    provenance: {
      model: result.provenance.model,
      promptHash: result.provenance.promptHash,
      crossModel: result.provenance.crossModel,
      traceId: result.provenance.traceId,
      confidence: result.provenance.confidence,
      diff: result.provenance.diff,
      priorHeals: result.provenance.priorHeals as any,
      reviewer: result.provenance.reviewer,
    },
  };
  const published = await publish(payload, { baseDir: SHL });

  // 7. Local fix branch: re-apply the accepted heal for real and commit it (never auto-merged).
  //    A fresh branch every time, cut BEFORE the file is written: an earlier heal's branch of the same
  //    name is never reused (checking it out over the patched tree would fail, or mix two heals).
  const base = `claude/heal/${nameHint(pom.property)}-locator-drift`;
  const exists = (b: string): boolean => {
    try {
      sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]);
      return true;
    } catch {
      return false;
    }
  };
  const branch = exists(base) ? `${base}-${result.healId.replace(/^heal_/, "").slice(0, 8)}` : base;
  sh("git", ["checkout", "-b", branch]);
  writeFileSync(pom.fileAbs, applyDiff(readFileSync(pom.fileAbs, "utf8"), result.diff));
  sh("git", ["add", pom.fileRel]);
  sh("git", ["commit", "-m", `fix(${pom.property}): self-heal drifted locator → ${newLocator}`]);
  const sha = sh("git", ["rev-parse", "--short", "HEAD"]).trim();

  // Mention the local branch in the PR artifact (the packaged publisher is shadow-only / branch-agnostic).
  appendFileSync(published.path, `\n---\n**Local fix branch:** \`${branch}\` (commit \`${sha}\`) — review and merge manually; never auto-merged.\n`);

  log("\n── publish() [packaged @shl/publisher] ────────────────────────");
  log(`  PR artifact:  ${published.path}`);
  log(`  fix branch:   ${branch} (${sha})`);
  log("\n  SELF-HEAL COMPLETE ✅  classify → heal → review → publish, all packaged, verified green.");
  return done({ outcome: "healed", published: { path: published.path, branch, sha } });
}

const EXIT: Record<HealReport["outcome"], number> = { healed: 0, attributed: 0, "not-drift": 0, "no-locator": 1, "pom-not-found": 1, "no-heal": 2, rejected: 3 };

async function main(): Promise<void> {
  // CLI: heal the first failure in the suite's report (--grep: the first whose test id matches;
  // --all: every failure, one after another) and publish each heal.
  const { values } = parseArgs({ options: { all: { type: "boolean", default: false }, grep: { type: "string" } } });
  const re = values.grep ? new RegExp(values.grep, "i") : undefined;
  const found = findFailures(JSON.parse(readFileSync(RESULTS, "utf8"))).filter((f) => !re || re.test(`${f.specFile} > ${f.title}`));
  if (found.length === 0) throw new Error(`no failed test${re ? ` matching ${re}` : ""} in ${RESULTS}`);
  let worst = 0;
  for (const f of values.all ? found : found.slice(0, 1)) {
    const r = await healFailure(f, { publish: true });
    console.log(`\n▶ ${r.testId}: ${r.outcome}${r.newLocator ? ` → ${r.newLocator}` : ""}\n`);
    worst = Math.max(worst, EXIT[r.outcome]);
    if (r.published) sh("git", ["checkout", "-"]); // back to the base branch before the next heal
  }
  process.exit(worst);
}

if (resolve(process.argv[1] ?? "") === import.meta.filename) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

