// Harvest a labelled GATE-1 corpus from REAL failures of the reference suite on the live site.
//
//   pnpm exec tsx scripts/harvest-corpus.ts [--only cond,cond] [--cap 5] [--out DIR] [--dry-run]
//
// Every fixture is a failure Playwright actually produced, run under ONE controlled cause, so its
// bucket is known by construction rather than by reading the message:
//   - locator-drift   each healable drift in <suite>/src/drift/catalog.ts (DRIFT=<name>): the failures
//                     whose error names the drift's oldSelector; plus the site's own live drift
//                     (the no-drift baseline's failures on a selector the site renamed, LIVE_DRIFT).
//   - the rest        a fault module from scripts/faults/ run as the suite's PAGE_HOOK (timing,
//                     environment, data, product regressions), or an unreachable base URL.
// Bundles are built by the same toBundle the loop uses, diagnostics read from each failing attempt's
// trace. Remove-kind drift controls are NOT harvested: from the failure alone a deleted element looks
// exactly like a renamed one (the healer, not the classifier, is what refuses those).
//
// Writes <bucket>-<signature>.json into packages/classifier/test/fixtures/labelled (deterministic
// names, so a re-harvest overwrites instead of piling up). Needs the network; the suite must have the
// PAGE_HOOK fixture (monkeytype-e2e's src/fixtures/fixtures.ts).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Bucket } from "@shl/core";
import { labelledFilename, serializeLabelled, type LabelledBundle } from "@shl/classifier";
import { findFailures, loadEnv, toBundle, type Found } from "./real-suite.js";

loadEnv();

const SHL = resolve(import.meta.dirname, "..");
const SUITE = process.env.SHL_SUITE_DIR ?? process.env.SHL_E2E_DIR ?? resolve(SHL, "../monkeytype-e2e");
const BASE_URL = process.env.SHL_BASE_URL ?? "https://monkeytype.com";
const FAULTS = join(import.meta.dirname, "faults");

/** Selectors the live site itself renamed (2026-11-28): baseline failures on these are real drift. */
export const LIVE_DRIFT = ["#restartTestButton", ".group.wpm .bottom"];

export interface Condition {
  name: string;
  bucket: Bucket;
  env?: Record<string, string>;
  /** Restrict the run to matching tests (Playwright --grep). */
  grep?: string;
  retries?: number;
  /** Which of the run's failures this condition caused. */
  select: (f: Found) => boolean;
}

const fault = (name: string, bucket: Bucket, rest: Partial<Condition> = {}): Condition => ({
  name,
  bucket,
  env: { PAGE_HOOK: join(FAULTS, `${name}.mts`) },
  select: () => true,
  ...rest,
});

/** Needs the catalog, so built at run time. */
async function conditions(): Promise<Condition[]> {
  const catalog: { name: string; kind?: string; oldSelector: string }[] = (await import(join(SUITE, "src/drift/catalog.ts"))).DRIFTS;
  return [
    {
      name: "live-drift",
      bucket: "locator-drift",
      select: (f) => LIVE_DRIFT.some((s) => f.message.includes(s)),
    },
    ...catalog
      .filter((d) => d.kind !== "remove")
      .map((d): Condition => ({
        name: `drift-${d.name}`,
        bucket: "locator-drift",
        env: { DRIFT: d.name },
        select: (f) => f.message.includes(d.oldSelector),
      })),
    // Only attempts that failed AND then passed on retry: the canonical flake.
    fault("slow-words", "timing-flake", { retries: 1, select: (f) => f.rerunPassed }),
    fault("words-503", "environment"),
    { name: "unreachable", bucket: "environment", env: { MONKEYTYPE_BASE_URL: "http://127.0.0.1:9" }, select: () => true },
    fault("words-tampered", "data"),
    fault("title-regression", "real-regression", { grep: "home page loads" }),
    fault("restart-noop", "real-regression", { grep: "restart button" }),
    fault("numbers-broken", "real-regression", { grep: "enabling numbers" }),
    fault("words-off-by-one", "real-regression", { grep: "renders that many words" }),
  ];
}

/** Run the suite once under `c`; its failures, with traces kept in a private output dir. */
function run(c: Condition, work: string): Found[] {
  const report = join(work, `${c.name}.json`);
  const args = ["playwright", "test", "--workers=4", "--reporter=json", `--output=${join(work, c.name)}`];
  if (c.grep) args.push("--grep", c.grep);
  if (c.retries !== undefined) args.push(`--retries=${c.retries}`);
  const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report, ...c.env };
  if (!c.env?.DRIFT) delete env.DRIFT;
  try {
    execFileSync("npx", args, { cwd: SUITE, env, stdio: "ignore" });
  } catch {
    // failures are the point
  }
  return existsSync(report) ? findFailures(JSON.parse(readFileSync(report, "utf8"))) : [];
}

/** Machine paths out of a message, so fixtures are portable and private. */
export function scrub(text: string, suiteDir: string): string {
  return text.split(suiteDir).join("<suite>").split(homedir()).join("~");
}

/** One labelled fixture from a real failure (stable ids, no machine-local artifacts). */
export function toLabelled(f: Found, c: Condition, i: number, baseURL: string): LabelledBundle & { harvest: { condition: string } } {
  const bundle = toBundle(f, { suiteDir: SUITE, baseURL });
  return {
    trueBucket: c.bucket,
    harvest: { condition: c.name },
    bundle: {
      ...bundle,
      failureId: `fx-${c.name}-${i}`,
      error: { message: scrub(bundle.error.message, SUITE) },
      consoleErrors: bundle.consoleErrors.map((e) => scrub(e, SUITE)),
      artifacts: {},
      createdAt: "2026-11-29T00:00:00.000Z",
    },
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      only: { type: "string" },
      cap: { type: "string", default: "5" },
      out: { type: "string", default: join(SHL, "packages/classifier/test/fixtures/labelled") },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const only = values.only ? new Set(values.only.split(",")) : undefined;
  const cap = Number(values.cap);
  const work = mkdtempSync(join(tmpdir(), "shl-harvest-"));
  mkdirSync(values.out, { recursive: true });

  let total = 0;
  for (const c of (await conditions()).filter((x) => !only || only.has(x.name))) {
    const baseURL = c.env?.MONKEYTYPE_BASE_URL ?? BASE_URL;
    const picked = run(c, work).filter(c.select).slice(0, cap);
    for (const [i, f] of picked.entries()) {
      const fx = toLabelled(f, c, i, baseURL);
      const file = join(values.out, labelledFilename(fx));
      if (!values["dry-run"]) writeFileSync(file, serializeLabelled(fx) + "\n");
      total++;
    }
    console.log(`${c.name.padEnd(30)} ${c.bucket.padEnd(16)} ${picked.length} fixture(s)${picked[0] ? `  e.g. ${picked[0].title}` : ""}`);
  }
  console.log(`\n${total} fixture(s) ${values["dry-run"] ? "(dry run, nothing written)" : `written to ${values.out}`}`);
}

if (resolve(process.argv[1] ?? "") === import.meta.filename) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
