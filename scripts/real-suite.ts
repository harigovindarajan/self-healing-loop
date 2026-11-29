// Shared ingestion for the real-suite scripts: turn an EXTERNAL Playwright results.json into the
// framework's FailureBundle. Kept in one place so bridge-real-suite.ts (front half: classify only)
// and heal-real-suite.ts (the full packaged driver) don't carry divergent copies of the report
// walker + bundle assembly.
import { basename, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { stripAnsi } from "@shl/collector";
import type { FailureBundle } from "@shl/core";
import type { DomElement } from "@shl/healer";
import { toDomElements, toHtml, traceDiagnostics, traceDom } from "./trace-dom.js";
import { attributeBreak, extractChain, prefixes, segmentSelector, splitChain, type Attribution } from "./locator-chain.js";

/**
 * Load the loop repo's `.env` (one dir up from scripts/) into process.env BEFORE any env is read —
 * the framework packages read process.env lazily, so call this first thing in a script's main().
 * Node 24's built-in parser handles the `export ` prefix and inline `#` comments. A missing or
 * unreadable file is a no-op: the ambient shell environment is then the source.
 */
export function loadEnv(): void {
  try {
    process.loadEnvFile(join(import.meta.dirname, "..", ".env"));
  } catch {
    // no .env (or unreadable) → rely on whatever is already in the environment
  }
}

export interface Found {
  title: string;
  specFile: string;
  /** Playwright project (browser/config) the test ran under, when the report names one. */
  projectName?: string;
  status: FailureBundle["status"];
  message: string;
  trace?: string;
  /** Attempts beyond the first (Playwright retries actually used). */
  retries: number;
  /** A later attempt passed: Playwright marks the test "flaky". The canonical flake signal. */
  rerunPassed: boolean;
}

/**
 * Walk Playwright's nested suites/specs/tests, carrying the nearest spec file, and return EVERY test
 * that failed at least once, in report order. Each entry is the test's first failing attempt, plus
 * how many retries ran and whether one of them passed.
 */
export function findFailures(node: any, file = ""): Found[] {
  const out: Found[] = [];
  const nextFile = typeof node.file === "string" ? node.file : file;
  for (const spec of node.specs ?? []) {
    const specFile = typeof spec.file === "string" ? spec.file : nextFile;
    for (const t of spec.tests ?? []) {
      const results: any[] = t.results ?? [];
      const res = results.find((r) => r.status && r.status !== "passed" && r.error);
      if (!res) continue;
      out.push({
        title: spec.title,
        specFile: basename(specFile || "unknown.spec.ts"),
        projectName: typeof t.projectName === "string" && t.projectName ? t.projectName : undefined,
        status: res.status,
        message: stripAnsi(res.error.message ?? ""),
        trace: (res.attachments ?? []).find((a: any) => a.name === "trace")?.path,
        retries: Math.max(0, results.length - 1),
        rerunPassed: results.some((r) => r.status === "passed"),
      });
    }
  }
  for (const child of node.suites ?? []) out.push(...findFailures(child, nextFile));
  return out;
}

/** The first failure in the report (what the single-failure bridge and heal drivers act on). */
export function findFailure(node: any): Found | null {
  return findFailures(node)[0] ?? null;
}

/**
 * The drifted selector from the error text, statically: the BARE selector of the chain's first
 * segment (`#restartButton`, `[data-ui-element="testConfig"]`), else the first locator call. This is
 * a guess: which segment of a chain broke needs the live page (see {@link probeBreak}).
 */
export function extractLocator(message: string): string | undefined {
  const chain = extractChain(message);
  const first = chain ? splitChain(chain)[0] : undefined;
  return first ? segmentSelector(first) : /getByRole\([^)]*\)/.exec(message)?.[0];
}

// ── live helpers (run inside the suite, with the suite's Playwright) ──────────────────────────────

/**
 * Run one of this repo's browser helpers (scripts/*.mjs) with cwd = the suite, so Playwright resolves
 * from the suite. tsx is preloaded so SHL_PAGE_INIT may point at a TypeScript module in the suite.
 */
export function runSuiteHelper(suiteDir: string, helper: string, args: string[]): string {
  const tsx = createRequire(import.meta.url).resolve("tsx");
  return execFileSync(process.execPath, ["--import", tsx, join(import.meta.dirname, helper), ...args], {
    cwd: suiteDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * The page the failing test was on, from its retained trace: the last frame snapshot on the app's
 * origin (this catches client-side navigation, e.g. a nav click to /about), else the last `goto`
 * resolved against `baseURL`, else `baseURL`.
 */
export function traceUrl(trace: string | undefined, suiteDir: string, baseURL: string): string {
  if (!trace) return baseURL;
  try {
    const zip = isAbsolute(trace) ? trace : join(suiteDir, trace);
    const names = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n");
    const origin = new URL(baseURL).origin;
    let snapshot: string | undefined;
    let goto: string | undefined;
    for (const name of names.filter((n) => /^\d+-trace\.trace$/.test(n))) {
      const text = execFileSync("unzip", ["-p", zip, name], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
      for (const m of text.matchAll(/"frameUrl":"([^"]+)"/g)) if (m[1]!.startsWith(origin)) snapshot = m[1];
      for (const m of text.matchAll(/"method":"goto","params":\{"url":"([^"]+)"/g)) goto = m[1];
    }
    if (snapshot) return snapshot;
    return goto ? new URL(goto, baseURL).href : baseURL;
  } catch {
    return baseURL;
  }
}

/**
 * Which segment of the failing locator chain broke, judged on the live page: probe every chain
 * prefix and take the first that matches nothing. Undefined when the error names no locator, or
 * every prefix matches (the element is there, so this isn't a missing-element failure).
 */
export function probeBreak(message: string, url: string, suiteDir: string): Attribution | undefined {
  // `url` may also be `html:<file>`: a saved page (see failurePage) instead of a live one.
  const chain = extractChain(message);
  if (!chain) return undefined;
  const segments = splitChain(chain);
  const counts = JSON.parse(runSuiteHelper(suiteDir, "locator-probe.mjs", [url, ...prefixes(segments)])) as number[];
  return attributeBreak(segments, counts);
}

/**
 * The failing page as the test saw it, from the trace's last DOM snapshot: its elements (the
 * healer's DOM candidates) and a static HTML copy saved under `dir` (for the locator probe).
 * Undefined when the failure has no trace or the trace has no snapshot on `baseURL`'s origin.
 */
export function failurePage(
  f: Pick<Found, "trace">,
  suiteDir: string,
  baseURL: string,
  dir: string,
): { url: string; elements: DomElement[]; htmlFile: string } | undefined {
  if (!f.trace) return undefined;
  const dom = traceDom(isAbsolute(f.trace) ? f.trace : join(suiteDir, f.trace), new URL(baseURL).origin);
  if (!dom) return undefined;
  mkdirSync(dir, { recursive: true });
  const htmlFile = join(dir, `page-${createHash("sha256").update(f.trace).digest("hex").slice(0, 12)}.html`);
  writeFileSync(htmlFile, toHtml(dom.root));
  return { url: dom.url, elements: toDomElements(dom.root), htmlFile };
}

/**
 * results.json failure → FailureBundle. An external suite has no SHL recorder fixture, so the
 * console/network diagnostics come from the failing attempt's trace when `from` names the suite and
 * its base URL (see traceDiagnostics for the scoping); without it they stay empty.
 */
export function toBundle(f: Found, from?: { suiteDir: string; baseURL: string }): FailureBundle {
  const diag =
    f.trace && from
      ? traceDiagnostics(isAbsolute(f.trace) ? f.trace : join(from.suiteDir, f.trace), new URL(from.baseURL).origin)
      : { consoleErrors: [], networkFailures: [] };
  return {
    failureId: randomUUID(),
    testId: `${f.specFile} > ${f.title}`,
    specFile: f.specFile,
    title: f.title,
    status: f.status,
    error: { message: f.message },
    failedLocator: extractLocator(f.message),
    retries: f.retries,
    rerunPassed: f.rerunPassed,
    consoleErrors: diag.consoleErrors,
    networkFailures: diag.networkFailures,
    artifacts: { trace: f.trace },
    createdAt: new Date().toISOString(),
  };
}
