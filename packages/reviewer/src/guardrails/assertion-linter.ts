/**
 * Guardrail 3 — assertion-strength linter (refinement B: an SRP unit behind the shared
 * `Guardrail` contract, authored BEFORE the Reviewer; the Reviewer merely COMPOSES it).
 *
 * Responsibility (single): inspect a proposed heal's diff and REJECT any change that WEAKENS the
 * assertions in a test/support file. A "self-healing" loop that is allowed to make a red test green
 * by softening what it checks would silently erode the suite — so the Reviewer must block these:
 *
 *   1. Matcher downgrade        : `toBe`/`toEqual`/`toStrictEqual` -> `toContain`/`toMatch`/...
 *   2. Exact -> regex           : an exact string assertion argument replaced by a RegExp literal
 *                                 (e.g. `toHaveText("Saved")` -> `toHaveText(/Saved/)`).
 *   3. Timeout inflation        : a `{ timeout: N }` (or `.setTimeout(N)`) value increased.
 *   4. Removed expectation       : the changed source has strictly FEWER `expect(...)` calls than
 *                                 before — an assertion was deleted to make the test pass.
 *
 * It parses with ts-morph (the only extra dependency the boundary allows here), reconstructing the
 * "before" source from the diff's `removedLines` and the "after" source from `addedLines` as two
 * in-memory source files, extracting comparable assertion facts from each, and comparing them. It
 * NEVER touches the network, the DB, or the real filesystem (ts-morph runs fully in-memory), so it
 * is trivially offline-testable: everything arrives on the injected `GuardrailContext`.
 *
 * Boundary: @shl/reviewer is an adapter — this file imports ONLY the shared guardrail contract
 * (which itself imports @shl/core) and ts-morph. No other adapter (@shl/classifier, @shl/db, ...)
 * is imported, satisfying the dependency-cruiser `no-adapter-to-adapter` rule.
 */
import { Project, SyntaxKind, ts } from "ts-morph";
import type {
  Guardrail,
  GuardrailContext,
  GuardrailResult,
} from "./types.js";

/** Matchers we treat as STRONG (exact) and the WEAKER matchers a downgrade lands on. */
const STRONG_MATCHERS = new Set([
  "toBe",
  "toEqual",
  "toStrictEqual",
  "toHaveText",
  "toHaveValue",
]);
const WEAK_MATCHERS = new Set([
  "toContain",
  "toContainText",
  "toContainEqual",
  "toMatch",
  "toHaveText", // only "weaker" when its argument also became a regex; handled via exactArgs.
]);

/**
 * A normalised, comparable view of the assertions in one source snippet. Plain data so the
 * before/after comparison is a pure diff of two of these — no AST escapes this module.
 */
interface AssertionFacts {
  /** Count of `expect(...)` call expressions (Playwright `await expect(...)` included). */
  expectCount: number;
  /** Multiset of matcher names invoked on an `expect(...)` (e.g. "toBe", "toContain"). */
  matchers: string[];
  /** True when at least one assertion argument is an exact string literal. */
  hasExactStringArg: boolean;
  /** True when at least one assertion argument is a RegExp literal. */
  hasRegexArg: boolean;
  /** Largest `{ timeout: N }` / `.setTimeout(N)` numeric value seen (0 when none). */
  maxTimeout: number;
}

/** True for files whose assertions matter: spec/test files and test-support/helpers. */
function isTestOrSupportFile(path: string): boolean {
  const p = path.toLowerCase();
  if (/\.(spec|test)\.[cm]?[jt]sx?$/.test(p)) return true;
  // test-support / helpers / fixtures living under a tests tree (but NOT page-objects).
  if (/\.(po|page)\.[cm]?[jt]sx?$/.test(p)) return false;
  if (/(^|\/)(support|helpers?|fixtures)\//.test(p) && /\.[cm]?[jt]sx?$/.test(p)) {
    return true;
  }
  return false;
}

/** Parse a source snippet in-memory and distil its assertion facts. */
function extractFacts(source: string): AssertionFacts {
  const project = new Project({
    useInMemoryFileSystem: true,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: {
      allowJs: true,
      // Tolerate the snippet being a syntactic fragment (it may be detached from its describe()).
      target: ts.ScriptTarget.Latest,
    },
  });
  // `.tsx` so JSX-ish fragments never hard-fail the parse; we only read call expressions.
  const file = project.createSourceFile("__snippet__.tsx", source, {
    overwrite: true,
  });

  const facts: AssertionFacts = {
    expectCount: 0,
    matchers: [],
    hasExactStringArg: false,
    hasRegexArg: false,
    maxTimeout: 0,
  };

  for (const call of file.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const expr = call.getExpression();

    // (a) `expect(...)` calls — count them and remember exact-vs-regex arguments.
    if (expr.getKind() === SyntaxKind.Identifier && expr.getText() === "expect") {
      facts.expectCount++;
      for (const arg of call.getArguments()) {
        if (arg.getKind() === SyntaxKind.StringLiteral) facts.hasExactStringArg = true;
        if (arg.getKind() === SyntaxKind.RegularExpressionLiteral) facts.hasRegexArg = true;
      }
      continue;
    }

    // (b) Matcher calls — `expect(x).toBe(y)` / `await expect(l).toHaveText(/y/)`.
    if (expr.getKind() === SyntaxKind.PropertyAccessExpression) {
      const access = expr.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
      const name = access.getName();
      if (STRONG_MATCHERS.has(name) || WEAK_MATCHERS.has(name)) {
        facts.matchers.push(name);
        for (const arg of call.getArguments()) {
          if (arg.getKind() === SyntaxKind.StringLiteral) facts.hasExactStringArg = true;
          if (arg.getKind() === SyntaxKind.RegularExpressionLiteral) facts.hasRegexArg = true;
        }
      }
      // (c) `.setTimeout(N)` style timeout inflation.
      if (name === "setTimeout") {
        const [first] = call.getArguments();
        if (first?.getKind() === SyntaxKind.NumericLiteral) {
          facts.maxTimeout = Math.max(facts.maxTimeout, Number(first.getText()));
        }
      }
    }
  }

  // (d) `{ timeout: N }` option-bag inflation, anywhere in the snippet.
  for (const prop of file.getDescendantsOfKind(SyntaxKind.PropertyAssignment)) {
    if (prop.getName() === "timeout") {
      const init = prop.getInitializer();
      if (init?.getKind() === SyntaxKind.NumericLiteral) {
        facts.maxTimeout = Math.max(facts.maxTimeout, Number(init.getText()));
      }
    }
  }

  return facts;
}

/** Count how many of `names` are STRONG (exact) matchers. */
function strongCount(names: string[]): number {
  let n = 0;
  for (const m of names) if (STRONG_MATCHERS.has(m) && !WEAK_MATCHERS.has(m)) n++;
  return n;
}
/** Count how many of `names` are WEAK matchers. */
function weakCount(names: string[]): number {
  let n = 0;
  for (const m of names) if (WEAK_MATCHERS.has(m) && !STRONG_MATCHERS.has(m)) n++;
  return n;
}

export const assertionLinter: Guardrail = {
  id: "assertion-strength",
  description:
    "Rejects heals that weaken test assertions (matcher downgrade, exact->regex, timeout inflation, or a removed expect()).",

  check(ctx: GuardrailContext): GuardrailResult {
    const { diff } = ctx;

    // Only assertions in test/support files matter; a POM-only edit is out of scope -> pass.
    const touchesTestOrSupport = diff.changedFiles.some(isTestOrSupportFile);
    if (!touchesTestOrSupport) {
      return {
        ok: true,
        reason: "No test/support file in the diff; assertion strength not affected.",
      };
    }

    // "Before" = removed lines, "After" = added lines — parsed as two in-memory snippets.
    const before = extractFacts(diff.removedLines.join("\n"));
    const after = extractFacts(diff.addedLines.join("\n"));

    // 4. Removed expectation: strictly fewer expect(...) calls after the change.
    if (after.expectCount < before.expectCount) {
      return {
        ok: false,
        action: "block",
        reason: `Assertion removed: expect() count dropped ${before.expectCount} -> ${after.expectCount}. A heal must not delete assertions.`,
      };
    }

    // 1. Matcher downgrade: strong matchers replaced by weak ones (exact count fell while weak rose).
    if (strongCount(after.matchers) < strongCount(before.matchers) && weakCount(after.matchers) > weakCount(before.matchers)) {
      return {
        ok: false,
        action: "block",
        reason: `Matcher weakened: exact matcher(s) [${before.matchers.join(", ")}] downgraded to looser matcher(s) [${after.matchers.join(", ")}].`,
      };
    }

    // 2. Exact -> regex: an exact string assertion became a RegExp.
    if (before.hasExactStringArg && !before.hasRegexArg && after.hasRegexArg && !after.hasExactStringArg) {
      return {
        ok: false,
        action: "block",
        reason: "Assertion weakened: an exact string expectation was replaced by a looser regex match.",
      };
    }

    // 3. Timeout inflation: the largest timeout value grew.
    if (after.maxTimeout > before.maxTimeout && before.maxTimeout > 0) {
      return {
        ok: false,
        action: "block",
        reason: `Timeout inflated: ${before.maxTimeout}ms -> ${after.maxTimeout}ms. A heal must fix the locator, not paper over slowness with a longer timeout.`,
      };
    }

    return {
      ok: true,
      reason: "Assertion strength preserved (no matcher downgrade, exact->regex, timeout inflation, or removed expect).",
    };
  },
};

export default assertionLinter;
