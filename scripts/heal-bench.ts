// Heal benchmark: score the loop against the suite's own drift catalog, where every answer is known.
//
//   pnpm exec tsx scripts/heal-bench.ts [--drifts a,b] [--all-cases] [--llm] [--out bench.json]
//
// For each drift in <suite>/src/drift/catalog.ts:
//   1. run the suite with DRIFT=<name> (the suite renames that hook in the live DOM);
//   2. cases = failures whose error names the drift's oldSelector (the failures the drift caused);
//   3. per case, score ATTRIBUTION: did we name oldSelector as the broken locator? Both the static
//      guess (first chain segment) and the live chain probe are scored, so the gain is measurable;
//   4. heal one case per drift (every case with --all-cases) through the real classify → heal →
//      review path, unpublished, and score it: POM file = catalog.pom, outcome healed, and the new
//      locator matches catalog.healedSelector (a heal is only accepted after 3 green reruns anyway).
//      A negative control (healedSelector null: the element was deleted, not renamed) scores right
//      only when the loop does NOT heal it; a heal there would be masking a real bug.
//      The healed case is one whose test is GREEN in a no-drift baseline run: a test that is red for
//      another reason can't go green after any locator fix, so it can't verify a heal.
//
// The suite's POMs are restored after every rerun (heal-real-suite's runner); nothing is committed.
// --llm turns on the live models (SHL_AGENT_ENABLED): the local classifier + the opencode healer.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { extractLocator, findFailures, loadEnv, type Found } from "./real-suite.js";

loadEnv();

interface Drift {
  name: string;
  kind?: string;
  attr?: string;
  oldSelector: string;
  pom: string;
  /** null: a negative control with no correct heal. */
  healedSelector: string | null;
}

export interface CaseRow {
  drift: string;
  testId: string;
  staticOk: boolean;
  probeOk: boolean;
  broken?: string;
  pomOk?: boolean;
  outcome?: string;
  newLocator?: string;
  healOk?: boolean;
  ms?: number;
  /** The test passes with no drift (so a correct heal can green it). */
  baselineGreen: boolean;
}

const { values: args } = parseArgs({
  options: {
    drifts: { type: "string" },
    "all-cases": { type: "boolean", default: false },
    llm: { type: "boolean", default: false },
    workers: { type: "string", default: "6" },
    out: { type: "string" },
  },
});

const SHL = resolve(import.meta.dirname, "..");
const SUITE = process.env.SHL_SUITE_DIR ?? process.env.SHL_E2E_DIR ?? resolve(SHL, "../monkeytype-e2e");
const PAGE_INIT = join(SUITE, "src/drift/page-init.ts");

/** What a drift changes (the catalog's own driftChange when it has one). */
export function changeOf(d: Drift): string {
  if (d.kind === "remove") return "remove";
  if (d.kind === "retext") return "text";
  if (d.attr === "id" || d.attr === "class" || d.attr === "role") return d.attr;
  return "data";
}

/** Right for a drift: healed onto the catalog's hook; for a negative control: anything but healed. */
export function healIsRight(outcome: string | undefined, newLocator: string | undefined, healed: string | null): boolean {
  return healed === null ? outcome !== "healed" : outcome === "healed" && matchesHealed(newLocator, healed);
}

/** A heal is right when the new locator targets the catalog's healed hook (quote style aside). */
export function matchesHealed(newLocator: string | undefined, healed: string): boolean {
  if (!newLocator) return false;
  const norm = (s: string) => s.replace(/["'`]/g, "'").replace(/\s+/g, "");
  return norm(newLocator).includes(norm(healed));
}

/** Drift-caused failures: the error names the drift's old selector. */
export function casesFor(found: Found[], drift: Drift): Found[] {
  return found.filter((f) => f.message.includes(drift.oldSelector));
}

const key = (f: Pick<Found, "specFile" | "title">): string => `${f.specFile} > ${f.title}`;

/** Cases whose test is green without drift first (stable otherwise), so the healed case can verify. */
export function verifiableFirst(cases: Found[], baselineRed: ReadonlySet<string>): Found[] {
  return [...cases.filter((f) => !baselineRed.has(key(f))), ...cases.filter((f) => baselineRed.has(key(f)))];
}

function runSuite(drift?: string): Found[] {
  const env = { ...process.env };
  if (drift) env.DRIFT = drift;
  else delete env.DRIFT;
  try {
    execFileSync("npx", ["playwright", "test", `--workers=${args.workers}`], {
      cwd: SUITE,
      env,
      stdio: "ignore",
    });
  } catch {
    // failures are the point; the report is what we read
  }
  return findFailures(JSON.parse(readFileSync(join(SUITE, "test-results/results.json"), "utf8")));
}

function pct(n: number, d: number): string {
  return d ? `${n}/${d} (${Math.round((100 * n) / d)}%)` : "n/a";
}

async function main(): Promise<void> {
  if (args.llm) process.env.SHL_AGENT_ENABLED = "1";
  if (!existsSync(PAGE_INIT)) throw new Error(`${SUITE} has no src/drift/page-init.ts (the drift catalog this bench scores against)`);
  const catalog: Drift[] = (await import(join(SUITE, "src/drift/catalog.ts"))).DRIFTS;
  const wanted = args.drifts ? new Set(args.drifts.split(",")) : undefined;
  const drifts = catalog.filter((d) => !wanted || wanted.has(d.name));

  // Import after env is set: the heal driver reads SHL_* at module load.
  const { healFailure } = await import("./heal-real-suite.js");
  const rows: CaseRow[] = [];

  const baselineRed = new Set(runSuite().map(key));
  console.log(`baseline (no drift): ${baselineRed.size} failing test(s)${baselineRed.size ? `: ${[...baselineRed].join("; ")}` : ""}`);

  for (const drift of drifts) {
    console.log(`\n═══ ${drift.name}: ${drift.oldSelector} → ${drift.healedSelector ?? "(removed: must NOT heal)"}`);
    process.env.DRIFT = drift.name;
    process.env.SHL_PAGE_INIT = PAGE_INIT;
    const cases = verifiableFirst(casesFor(runSuite(drift.name), drift), baselineRed);
    console.log(`  ${cases.length} failure(s) caused by this drift`);

    for (const [i, f] of cases.entries()) {
      const heal = args["all-cases"] || i === 0;
      const r = await healFailure(f, { publish: false, log: heal ? (s) => console.log(`    ${s}`) : () => {}, attributeOnly: !heal });
      const row: CaseRow = {
        drift: drift.name,
        testId: r.testId,
        staticOk: extractLocator(f.message) === drift.oldSelector,
        probeOk: r.attribution === "probe" && r.broken === drift.oldSelector,
        broken: r.broken,
        ms: r.ms,
        baselineGreen: !baselineRed.has(key(f)),
      };
      if (heal) {
        Object.assign(row, {
          pomOk: r.pomFile === drift.pom,
          outcome: r.outcome,
          newLocator: r.newLocator,
          healOk: healIsRight(r.outcome, r.newLocator, drift.healedSelector),
        });
      }
      rows.push(row);
      console.log(
        `  ${row.probeOk ? "✓" : "✗"} attribution  ${row.testId.slice(0, 60)}  → ${row.broken}` +
          (heal ? `\n  ${row.healOk ? "✓" : "✗"} heal         ${row.outcome}${row.newLocator ? ` → ${row.newLocator}` : ""}  (${Math.round(r.ms / 1000)}s)` : ""),
      );
    }
  }
  delete process.env.DRIFT;

  const healed = rows.filter((r) => r.outcome !== undefined);
  console.log("\n═══ HEAL BENCH ═══");
  console.log(`drifts ${drifts.length} · cases ${rows.length} · healed-attempted ${healed.length}`);
  console.log(`attribution  static ${pct(rows.filter((r) => r.staticOk).length, rows.length)}   probe ${pct(rows.filter((r) => r.probeOk).length, rows.length)}`);
  console.log(`pom resolved ${pct(healed.filter((r) => r.pomOk).length, healed.length)}`);
  const negative = new Set(drifts.filter((d) => d.healedSelector === null).map((d) => d.name));
  const pos = healed.filter((r) => !negative.has(r.drift));
  const neg = healed.filter((r) => negative.has(r.drift));
  // Out of every catalog entry, not just the attempted ones: a drift that caused no failure is a miss.
  console.log(`healed right ${pct(pos.filter((r) => r.healOk).length, drifts.length - negative.size)}  (healed + reviewer-approved)`);
  if (negative.size) console.log(`refused (negative controls) ${pct(neg.filter((r) => r.healOk).length, negative.size)}`);
  console.log("\nby change:");
  for (const change of [...new Set(drifts.map(changeOf))]) {
    const names = new Set(drifts.filter((d) => changeOf(d) === change).map((d) => d.name));
    const hs = healed.filter((r) => names.has(r.drift));
    console.log(`  ${change.padEnd(8)} ${names.size} drift(s) · ${change === "remove" ? "refused" : "healed right"} ${pct(hs.filter((r) => r.healOk).length, names.size)}`);
  }
  console.log("\nper drift:");
  for (const d of drifts) {
    const h = healed.find((r) => r.drift === d.name);
    console.log(
      `  ${h?.healOk ? "✓" : "✗"} ${d.name.padEnd(22)} ${changeOf(d).padEnd(7)} ${h ? `${(h.outcome ?? "").padEnd(14)} ${h.newLocator ?? ""}` : "(no case)"}`,
    );
  }
  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(args.out, JSON.stringify({ suite: SUITE, llm: args.llm, rows }, null, 2));
    console.log(`\nwrote ${args.out}`);
  }
}

if (resolve(process.argv[1] ?? "") === import.meta.filename) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
