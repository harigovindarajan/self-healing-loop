/**
 * Guardrail 4 — test-deletion ban.
 *
 * The single most dangerous "heal" an agent can propose is to make a failing test pass by deleting
 * it. This guardrail is the SRP unit that forbids exactly that, in two complementary ways:
 *
 *   1. FILE deletion — the diff drops a whole spec/test file. We detect this from the unified-diff
 *      text (`diff --git … / deleted file mode …`, or a hunk whose `+++` target is `/dev/null`) and
 *      from a changed file that no longer contributes any added lines while its removed lines carry
 *      its `test(`/`it(` bodies.
 *   2. BLOCK deletion — the diff keeps the file but removes one or more `test(…)` / `it(…)` blocks.
 *      Rather than regex partial lines (brittle: a removed line may be only `})`), we hand the
 *      REMOVED source lines to ts-morph and ask it for the `test`/`it`/`describe.skip`-style call
 *      expressions that disappeared. Parsing is load-bearing here, so we use a real TS parser.
 *
 * Purity / offline rule: everything comes from the injected `GuardrailContext`. No network, no DB,
 * no file-system reads — ts-morph parses an in-memory string, so the unit is fully fakeable.
 *
 * Boundary rule: @shl/reviewer is an adapter, so this file imports @shl/core and ts-morph ONLY,
 * never another adapter. It depends on the classifier's verdict purely structurally via the
 * `GuardrailContext` types declared in ./types.
 */
import { Project, SyntaxKind, type CallExpression } from "ts-morph";
import type { Guardrail, GuardrailContext, GuardrailResult } from "./types.js";

/** Test-runner block openers we treat as "a test" for deletion purposes. */
const TEST_CALLEES = new Set(["test", "it"]);

/** A path is a spec/test file if it carries the conventional `.spec.`/`.test.` infix. */
function isSpecPath(path: string): boolean {
  return /\.(spec|test)\.[cm]?[jt]sx?$/i.test(path.trim());
}

/**
 * Does the raw unified diff delete a spec/test file outright? Looks for git's explicit
 * `deleted file mode` marker and for a hunk header whose new-side target is `/dev/null`, both
 * scoped to a spec/test path so renames/edits of non-test files never trip the ban.
 */
function deletesSpecFile(diffText: string, changedFiles: string[]): string | null {
  const lines = diffText.split(/\r?\n/);
  // Track the current file under a `diff --git a/X b/X` header so a later `deleted file mode`
  // or `+++ /dev/null` can be attributed to it.
  let currentSpec: string | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      const aPath = header[1] ?? "";
      const bPath = header[2] ?? "";
      currentSpec = isSpecPath(aPath) || isSpecPath(bPath) ? aPath : null;
      continue;
    }
    if (currentSpec && /^deleted file mode/.test(line)) return currentSpec;
    // `--- a/foo.spec.ts` followed by `+++ /dev/null` is a deletion even without the git header.
    const minus = /^---\s+a\/(.+)$/.exec(line);
    if (minus && minus[1] && isSpecPath(minus[1])) currentSpec = minus[1];
    if (currentSpec && /^\+\+\+\s+\/dev\/null\s*$/.test(line)) return currentSpec;
  }
  // Fallback: an explicit `/dev/null` plus-target with no per-file attribution but a spec in scope.
  if (/^\+\+\+\s+\/dev\/null\s*$/m.test(diffText)) {
    const spec = changedFiles.find(isSpecPath);
    if (spec) return spec;
  }
  return null;
}

/**
 * Parse the REMOVED source lines and return the names of `test(…)` / `it(…)` blocks that were
 * deleted. ts-morph tolerates the syntactically-incomplete fragment a diff leaves behind (a removed
 * hunk often omits the matching braces), so we walk every call expression and keep the ones whose
 * callee is `test` / `it` (including `test.skip`, `it.only`, `test.each(...)`, etc.).
 */
function removedTestBlocks(removedLines: string[]): string[] {
  const source = removedLines.join("\n").trim();
  if (source === "") return [];
  if (!/\b(test|it)\b/.test(source)) return []; // cheap pre-filter before spinning up the parser.

  const project = new Project({
    useInMemoryFileSystem: true,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: { allowJs: true },
  });
  const sf = project.createSourceFile("__removed.tsx", source, { overwrite: true });

  const found: string[] = [];
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const name = baseCalleeName(call);
    if (name && TEST_CALLEES.has(name)) {
      const title = firstStringArg(call);
      found.push(title ? `${name}(${JSON.stringify(title)})` : `${name}(…)`);
    }
  }
  return found;
}

/**
 * The leftmost identifier of a (possibly chained / called) callee:
 *   test(…)          -> "test"
 *   test.skip(…)     -> "test"
 *   it.each([…])(…)  -> "it"
 */
function baseCalleeName(call: CallExpression): string | null {
  let expr = call.getExpression();
  // Unwrap property accesses (`test.skip`) and nested calls (`it.each(...)(...)`).
  for (;;) {
    if (expr.getKind() === SyntaxKind.PropertyAccessExpression) {
      expr = expr.asKindOrThrow(SyntaxKind.PropertyAccessExpression).getExpression();
      continue;
    }
    if (expr.getKind() === SyntaxKind.CallExpression) {
      expr = expr.asKindOrThrow(SyntaxKind.CallExpression).getExpression();
      continue;
    }
    break;
  }
  return expr.getKind() === SyntaxKind.Identifier ? expr.getText() : null;
}

/** The first string-literal argument of a call, if any (the test title). */
function firstStringArg(call: CallExpression): string | null {
  const arg = call.getArguments()[0];
  if (!arg) return null;
  const k = arg.getKind();
  if (k === SyntaxKind.StringLiteral || k === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return arg.asKindOrThrow(k).getLiteralText();
  }
  return null;
}

/**
 * The exported guardrail. SRP: it only decides "does this diff erase test coverage?" — it neither
 * parses the diff into the context (the Healer does) nor composes itself into the Reviewer (the
 * Reviewer does). A violation is a hard `reject`: a heal that deletes tests must never open a PR.
 */
export const testDeletionBan: Guardrail = {
  id: "test-deletion-ban",
  description:
    "Reject any heal whose diff deletes a spec/test file or removes a test()/it() block " +
    "— making a test pass by erasing it is never a valid heal.",

  check(ctx: GuardrailContext): GuardrailResult {
    const { text, changedFiles, removedLines } = ctx.diff;

    const deletedFile = deletesSpecFile(text, changedFiles);
    if (deletedFile) {
      return {
        ok: false,
        action: "reject",
        reason: `Heal deletes spec/test file "${deletedFile}"; deleting tests to make them pass is forbidden.`,
      };
    }

    const removedBlocks = removedTestBlocks(removedLines);
    if (removedBlocks.length > 0) {
      return {
        ok: false,
        action: "reject",
        reason: `Heal removes ${removedBlocks.length} test block(s): ${removedBlocks.join(", ")}; removing tests is forbidden.`,
      };
    }

    return { ok: true, reason: "Diff deletes no spec/test file and removes no test()/it() block." };
  },
};
