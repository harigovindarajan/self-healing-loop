/**
 * pom-editor — applies a chosen candidate-locator edit to the page-object/support layer
 * ONLY, using ts-morph for a structural (not regex) rewrite, and emits a unified diff plus a
 * changed-line count so the Reviewer can enforce the diff cap (<= MAX_DIFF_LINES).
 *
 * Hard safety rules baked in here, not left to the caller:
 *   1. POM-only. The path must live under the page-object/support layer (`tests/poms/**` or
 *      `tests/support/**`). Product code (outside `tests/`) and spec/test files (`*.spec.ts`,
 *      `*.test.ts`, anything under a `tests/` root that is not poms/support) are REFUSED.
 *   2. Structural target. We rewrite the string/locator argument of a `page.locator(...)`,
 *      `this.x = page.locator(...)`, `getByTestId(...)` etc. assigned to a class property — never
 *      a free-floating string literal in spec assertions.
 *   3. Bounded. The unified diff and its changed-line count are returned so a caller can reject an
 *      edit that touches more than MAX_DIFF_LINES lines (a runaway rewrite is a real-regression
 *      smell, not a heal).
 *
 * Offline by construction: the editor takes an injected ts-morph `Project` (or builds an
 * in-memory one from a fixture string), so unit tests never touch the real repo on disk.
 *
 * Boundary: depends on ts-morph only. It does NOT import another @shl adapter.
 */
import { Project, QuoteKind, SyntaxKind, type SourceFile, type Node, type TemplateExpression } from "ts-morph";

/** Max lines a single heal may change; over this the edit is a smell, not a heal. */
export const MAX_DIFF_LINES = 20 as const;

/**
 * Declares which path fragments mark the editable page-object/support layer for a given repo. A file
 * is editable iff its POSIX path CONTAINS one of `roots` (and is not a spec/test file). This is the
 * generalisation of the old hard-coded `tests/{poms,support}/`: the guard's INTENT is "edit POMs
 * only, never specs, never product", and different repos lay their POMs out differently —
 * apps/sandbox under `tests/poms/`, the playwright-e2e suite under `src/pages/`. The default keeps
 * the sandbox behaviour byte-for-byte; a host with a different layout injects its own roots.
 */
export interface EditableLayer {
  /** Path fragments (POSIX, trailing slash) that mark editable POM files, e.g. `tests/poms/`. */
  roots: readonly string[];
}

/** The sandbox's page-object/support layer — the default when a host injects no override. */
export const DEFAULT_EDITABLE_LAYER: EditableLayer = {
  roots: ["tests/poms/", "tests/support/"],
};

/**
 * The minimum the editor needs from a candidate: the locator call as it should appear in source,
 * e.g. `getByRole("button", { name: "Next" })` or `locator("#words .word")`. Receiver-less — the
 * editor keeps the existing receiver (`page` / `this.page`) and replaces only the call after it.
 *
 * Structural on purpose: a full `CandidateLocator` from `./strategies` (which has `.expression`)
 * is assignable here without coupling the editor to the ranker.
 */
export interface LocatorCandidate {
  expression: string;
}

/** Identifies which locator in a POM to replace. */
export interface EditTarget {
  /**
   * Path of the file to edit, as it exists in the (injected or in-memory) project. Used both to
   * resolve the source file and to enforce the POM-only guard.
   */
  filePath: string;
  /**
   * The class-property name whose locator we are replacing (e.g. "words", "restartButton").
   * Targeting by property name keeps the edit structural and unambiguous.
   */
  property: string;
}

/** A single string change inside the file, in old→new form. */
export interface AppliedChange {
  property: string;
  before: string;
  after: string;
}

export interface PomEditResult {
  filePath: string;
  /** The full new file text after the edit. */
  newText: string;
  /** Unified diff (git-style headers) from old→new text. */
  diff: string;
  /** Number of changed lines (added + removed) in the diff — what the cap is measured against. */
  changedLines: number;
  /** True when changedLines <= MAX_DIFF_LINES. */
  withinCap: boolean;
  change: AppliedChange;
}

/** Thrown when the editor refuses to act (guard violation or target not found). */
export class PomEditError extends Error {
  constructor(
    message: string,
    readonly code:
      | "NOT_POM"
      | "IS_SPEC"
      | "IS_PRODUCT"
      | "FILE_NOT_FOUND"
      | "TARGET_NOT_FOUND"
      | "AMBIGUOUS_TARGET",
  ) {
    super(message);
    this.name = "PomEditError";
  }
}

/** Normalise to POSIX separators so the guards are platform-independent. */
function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * The POM-only guard. Returns nothing on success; throws a typed PomEditError otherwise.
 * Exported so the Healer/Reviewer can pre-flight a path without constructing a project.
 *
 *   - spec/test files (`*.spec.ts`/`*.test.ts`)  → IS_SPEC   (always refused, even inside a POM root)
 *   - inside a `tests/` tree but no editable root → NOT_POM
 *   - anything else outside the editable roots    → IS_PRODUCT
 *
 * `layer` declares the editable POM roots; it defaults to {@link DEFAULT_EDITABLE_LAYER} (the sandbox
 * `tests/{poms,support}/`), so existing callers are unaffected. A repo with a different POM layout
 * (e.g. `src/pages/`) passes its own roots.
 */
export function assertEditablePomPath(
  filePath: string,
  layer: EditableLayer = DEFAULT_EDITABLE_LAYER,
): void {
  const p = toPosix(filePath);
  const base = p.slice(p.lastIndexOf("/") + 1);

  // Spec/test files are NEVER editable, even when they sit inside a declared POM root.
  if (/\.(spec|test)\.[cm]?tsx?$/.test(base)) {
    throw new PomEditError(`refusing to edit a spec/test file: ${filePath}`, "IS_SPEC");
  }

  // Editable iff the path lies under one of the declared POM roots.
  if (layer.roots.some((root) => p.includes(root))) return;

  // Not editable — classify the refusal so the caller gets a useful code. A path inside a `tests/`
  // tree that missed every root is a non-POM test helper (NOT_POM); anything else is product code.
  if (p.includes("tests/")) {
    throw new PomEditError(
      `refusing to edit outside the page-object/support layer: ${filePath}`,
      "NOT_POM",
    );
  }
  throw new PomEditError(`refusing to edit non-test (product) code: ${filePath}`, "IS_PRODUCT");
}

/**
 * Build an in-memory ts-morph project from a single fixture file. Used by tests and by callers that
 * already hold the POM text in memory; nothing is read from or written to disk.
 */
export function inMemoryProject(filePath: string, text: string): Project {
  const project = new Project({
    useInMemoryFileSystem: true,
    manipulationSettings: { quoteKind: QuoteKind.Double },
    // Locator edits are structural; we never type-check, so skip loading lib files for speed.
    skipFileDependencyResolution: true,
  });
  project.createSourceFile(toPosix(filePath), text, { overwrite: true });
  return project;
}

/**
 * Find the locator call expression for `<property>` in the file. Two idiomatic POM shapes are
 * supported, and both resolve to the same `{ callNode, receiverText }` (the call after the receiver,
 * which we replace while preserving the receiver):
 *
 *   1. Constructor assignment — `this.<property> = <receiver>.<call>(...)`
 *      (apps/sandbox style: `this.words = page.locator("#words .word")`).
 *   2. Getter accessor        — `get <property>(): Locator { return <receiver>.<call>(...); }`
 *      (playwright-e2e style: `get restartButton() { return this.page.getByRole(...); }`).
 *
 * Both are collected; the existing ambiguity guard fires if a property is defined more than once.
 */
function findLocatorCall(source: SourceFile, property: string): {
  callNode: Node;
  receiverText: string;
} {
  const matches: { callNode: Node; receiverText: string }[] = [];

  // Shape 1: `this.<property> = <receiver>.<call>(...)`.
  for (const assign of source.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (assign.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    const left = assign.getLeft();
    // Left must be `this.<property>`.
    if (!left.isKind(SyntaxKind.PropertyAccessExpression)) continue;
    const lhs = left.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
    if (lhs.getExpression().getKind() !== SyntaxKind.ThisKeyword) continue;
    if (lhs.getName() !== property) continue;

    const right = assign.getRight();
    // Right must be a call chain rooted at a receiver, e.g. page.locator(...) /
    // page.getByRole(...).filter(...). We split off the leading receiver identifier
    // (`page` or `this.page`) and treat the remainder as the replaceable locator call.
    if (!right.isKind(SyntaxKind.CallExpression)) continue;
    const receiverText = leadingReceiver(right);
    if (receiverText === undefined) continue;
    matches.push({ callNode: right, receiverText });
  }

  // Shape 2: `get <property>() { return <receiver>.<call>(...); }`.
  for (const getter of source.getDescendantsOfKind(SyntaxKind.GetAccessor)) {
    if (getter.getName() !== property) continue;
    const body = getter.getBody();
    if (!body || !body.isKind(SyntaxKind.Block)) continue;
    // The locator getter's body is a single `return <receiver>.<call>(...)`; take that return's
    // top-level expression (not a nested return inside an inline callback).
    const ret = body
      .asKindOrThrow(SyntaxKind.Block)
      .getStatements()
      .find((s) => s.isKind(SyntaxKind.ReturnStatement));
    if (!ret) continue;
    const expr = ret.asKindOrThrow(SyntaxKind.ReturnStatement).getExpression();
    if (!expr || !expr.isKind(SyntaxKind.CallExpression)) continue;
    const receiverText = leadingReceiver(expr);
    if (receiverText === undefined) continue;
    matches.push({ callNode: expr, receiverText });
  }

  if (matches.length === 0) {
    throw new PomEditError(
      `no locator assignment found for property "${property}"`,
      "TARGET_NOT_FOUND",
    );
  }
  if (matches.length > 1) {
    throw new PomEditError(
      `property "${property}" is assigned a locator in ${matches.length} places; refusing an ambiguous edit`,
      "AMBIGUOUS_TARGET",
    );
  }
  return matches[0]!;
}

/**
 * Find the receiver text of a locator call chain — the object the FIRST method in the chain is
 * called on, which we preserve while replacing everything after it. For `page.locator("#x").first()`
 * the receiver is `page`; for `this.page.getByRole(...)` it is `this.page`.
 *
 * We descend through the chain to the bottom-most `<receiver>.method(` call (the one that anchors
 * the chain) and return its receiver. The receiver must be a simple `page`-style identifier or a
 * `this.<field>` access; anything else (e.g. a parenthesised expr, an array index) is rejected so
 * we never produce a malformed edit.
 */
function leadingReceiver(call: Node): string | undefined {
  // Descend the expression side through outer calls/property accesses to the innermost call.
  let node: Node = call;
  let innermostCall: Node | undefined;
  for (;;) {
    if (node.isKind(SyntaxKind.CallExpression)) {
      innermostCall = node;
      node = node.getExpression();
    } else if (node.isKind(SyntaxKind.PropertyAccessExpression)) {
      node = node.getExpression();
    } else {
      break;
    }
  }
  if (!innermostCall) return undefined;

  // The innermost call's callee is `<receiver>.method`; the receiver is that property access's
  // expression. (For `page.locator(...)` the callee is `page.locator`, receiver `page`.)
  const callee = innermostCall.asKindOrThrow(SyntaxKind.CallExpression).getExpression();
  if (!callee.isKind(SyntaxKind.PropertyAccessExpression)) return undefined;
  const receiver = callee.asKindOrThrow(SyntaxKind.PropertyAccessExpression).getExpression();

  // Accept a bare identifier (`page`) or a `this.<field>` access (`this.page`); reject the rest.
  if (receiver.isKind(SyntaxKind.Identifier)) return receiver.getText();
  if (
    receiver.isKind(SyntaxKind.PropertyAccessExpression) &&
    receiver.asKindOrThrow(SyntaxKind.PropertyAccessExpression).getExpression().getKind() ===
      SyntaxKind.ThisKeyword
  ) {
    return receiver.getText();
  }
  return undefined;
}

/**
 * Apply a candidate locator to a POM, returning the new text + a unified diff + changed-line count.
 * Pure with respect to disk: mutates only the in-memory ts-morph source, never saves.
 *
 * @throws PomEditError if the path is not editable, the file is absent, or the target is
 *   missing/ambiguous.
 */
export function applyLocatorEdit(
  project: Project,
  target: EditTarget,
  candidate: LocatorCandidate,
  layer: EditableLayer = DEFAULT_EDITABLE_LAYER,
): PomEditResult {
  // Guard 1: POM-only. Runs before we ever touch the AST.
  assertEditablePomPath(target.filePath, layer);

  const source = project.getSourceFile(toPosix(target.filePath));
  if (!source) {
    throw new PomEditError(`file not found in project: ${target.filePath}`, "FILE_NOT_FOUND");
  }

  const oldText = source.getFullText();
  const { callNode, receiverText } = findLocatorCall(source, target.property);

  const before = `${receiverText}.${stripReceiver(callNode.getText(), receiverText)}`;
  const after = `${receiverText}.${candidate.expression}`;

  // Structural replace: swap the whole `receiver.call(...)` expression for `receiver.<candidate>`.
  callNode.replaceWithText(after);

  const newText = source.getFullText();
  const diff = unifiedDiff(target.filePath, oldText, newText);
  const changedLines = countChangedLines(diff);

  return {
    filePath: target.filePath,
    newText,
    diff,
    changedLines,
    withinCap: changedLines <= MAX_DIFF_LINES,
    change: { property: target.property, before, after },
  };
}

/** One value of a parameterised selector that now has to render differently. */
export interface TemplateRemap {
  /** The placeholder value the drifted hook had (e.g. `about` in `[data-nav-item="${item}"]`). */
  from: string;
  /** The value the live hook has now (e.g. `info`). */
  to: string;
}

const quote = (v: string): string => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/**
 * Remap one value of the parameterised selector a POM method builds, e.g. in
 * `item(item) { return this.root.locator(`[data-nav-item="${item}"]`); }` render `info` where callers
 * pass `about`: the placeholder becomes `${item === 'about' ? 'info' : item}`. Callers (and specs)
 * keep passing the name they always did, so the edit stays inside the POM. The method/getter named
 * `target.property` must hold exactly one single-placeholder template literal.
 *
 * @throws PomEditError on a non-editable path, a missing file/method, or zero/several templates.
 */
export function applyTemplateRemap(
  project: Project,
  target: EditTarget,
  remap: TemplateRemap,
  layer: EditableLayer = DEFAULT_EDITABLE_LAYER,
): PomEditResult {
  const { source, template } = findSingleTemplate(project, target, layer);
  const oldText = source.getFullText();
  const placeholder = template.getTemplateSpans()[0]!.getExpression();
  const before = placeholder.getText();
  // A placeholder that is already an expression (an earlier remap) is parenthesised before reuse.
  const v = placeholder.isKind(SyntaxKind.Identifier) ? before : `(${before})`;
  const after = `${v} === ${quote(remap.from)} ? ${quote(remap.to)} : ${v}`;
  placeholder.replaceWithText(after);
  return editResult(target, source, oldText, before, after);
}

/** A new selector for a parameterised template; `from` marks where the placeholder goes in it. */
export interface TemplateRewrite {
  /** The placeholder value the old template rendered (e.g. `wpm` in `.group.${group} .bottom`). */
  from: string;
  /** The new selector as rendered for `from`, which must occur in it exactly once. */
  selector: string;
}

/**
 * Rewrite the parameterised selector a POM method builds when the drift changed its SHAPE, not one
 * value: `.group.${group} .bottom` becomes
 * `[data-ui-element="resultStat"]:has(:text-is("${group}")) [data-ui-element="resultStatValue"]`.
 * The new selector is given rendered for `from`; that one occurrence becomes the original
 * placeholder expression, so every caller's argument still flows through. Same single-template
 * rule as {@link applyTemplateRemap}.
 *
 * @throws PomEditError on a non-editable path, a missing file/method, zero/several templates, or a
 *   selector that doesn't contain `from` exactly once.
 */
export function applyTemplateRewrite(
  project: Project,
  target: EditTarget,
  rewrite: TemplateRewrite,
  layer: EditableLayer = DEFAULT_EDITABLE_LAYER,
): PomEditResult {
  const { source, template } = findSingleTemplate(project, target, layer);
  const parts = rewrite.selector.split(rewrite.from);
  if (parts.length !== 2) {
    throw new PomEditError(
      `rewrite selector must contain "${rewrite.from}" exactly once: ${rewrite.selector}`,
      "TARGET_NOT_FOUND",
    );
  }
  const oldText = source.getFullText();
  const before = template.getText();
  const raw = (s: string): string => s.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
  const expr = template.getTemplateSpans()[0]!.getExpression().getText();
  const after = `\`${raw(parts[0]!)}\${${expr}}${raw(parts[1]!)}\``;
  template.replaceWithText(after);
  return editResult(target, source, oldText, before, after);
}

/** The one single-placeholder template literal inside method/getter `target.property`. */
function findSingleTemplate(
  project: Project,
  target: EditTarget,
  layer: EditableLayer,
): { source: SourceFile; template: TemplateExpression } {
  assertEditablePomPath(target.filePath, layer);
  const source = project.getSourceFile(toPosix(target.filePath));
  if (!source) throw new PomEditError(`file not found in project: ${target.filePath}`, "FILE_NOT_FOUND");

  const members = [
    ...source.getDescendantsOfKind(SyntaxKind.MethodDeclaration),
    ...source.getDescendantsOfKind(SyntaxKind.GetAccessor),
  ].filter((m) => m.getName() === target.property);
  if (members.length === 0) {
    throw new PomEditError(`no method or getter "${target.property}" in ${target.filePath}`, "TARGET_NOT_FOUND");
  }
  const templates = members.flatMap((m) =>
    m.getDescendantsOfKind(SyntaxKind.TemplateExpression).filter((t) => t.getTemplateSpans().length === 1),
  );
  if (templates.length !== 1) {
    throw new PomEditError(
      `expected one single-placeholder template in "${target.property}", found ${templates.length}`,
      templates.length === 0 ? "TARGET_NOT_FOUND" : "AMBIGUOUS_TARGET",
    );
  }
  return { source, template: templates[0]! };
}

function editResult(target: EditTarget, source: SourceFile, oldText: string, before: string, after: string): PomEditResult {
  const newText = source.getFullText();
  const diff = unifiedDiff(target.filePath, oldText, newText);
  const changedLines = countChangedLines(diff);
  return {
    filePath: target.filePath,
    newText,
    diff,
    changedLines,
    withinCap: changedLines <= MAX_DIFF_LINES,
    change: { property: target.property, before, after },
  };
}

/** Remove a known leading `receiver.` so we can re-attach it consistently in before/after. */
function stripReceiver(callText: string, receiver: string): string {
  const prefix = `${receiver}.`;
  return callText.startsWith(prefix) ? callText.slice(prefix.length) : callText;
}

/**
 * Minimal unified diff for two texts (line-based LCS). Self-contained so the editor adds no diff
 * dependency. Emits git-style `---`/`+++` headers and `@@` hunks; equal context lines are kept
 * with a single leading space, matching standard unified-diff format.
 */
export function unifiedDiff(path: string, oldText: string, newText: string): string {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = diffLines(a, b);
  if (ops.every((op) => op.tag === "eq")) return "";

  const header = `--- a/${path}\n+++ b/${path}\n`;
  const body = renderHunks(ops, a, b);
  return header + body;
}

type Op = { tag: "eq" | "del" | "ins"; aIndex?: number; bIndex?: number };

function splitLines(text: string): string[] {
  // Keep a trailing empty segment out of the diff (files usually end in "\n").
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Classic LCS-based line diff. */
function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ tag: "eq", aIndex: i, bIndex: j });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ tag: "del", aIndex: i });
      i++;
    } else {
      ops.push({ tag: "ins", bIndex: j });
      j++;
    }
  }
  while (i < n) ops.push({ tag: "del", aIndex: i++ });
  while (j < m) ops.push({ tag: "ins", bIndex: j++ });
  return ops;
}

const CONTEXT = 3;

/** Group ops into hunks with up to CONTEXT lines of surrounding context, and render them. */
function renderHunks(ops: Op[], a: string[], b: string[]): string {
  // Indices of changed ops.
  const changedIdx = ops.map((op, i) => (op.tag === "eq" ? -1 : i)).filter((i) => i >= 0);
  if (changedIdx.length === 0) return "";

  // Build hunk ranges over the `ops` array, merging changes within 2*CONTEXT of each other.
  const ranges: { start: number; end: number }[] = [];
  for (const idx of changedIdx) {
    const start = Math.max(0, idx - CONTEXT);
    const end = Math.min(ops.length - 1, idx + CONTEXT);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  let out = "";
  for (const { start, end } of ranges) {
    const slice = ops.slice(start, end + 1);
    let aStart = -1;
    let bStart = -1;
    let aCount = 0;
    let bCount = 0;
    let lines = "";
    for (const op of slice) {
      if (op.tag === "eq") {
        if (aStart < 0) aStart = op.aIndex!;
        if (bStart < 0) bStart = op.bIndex!;
        aCount++;
        bCount++;
        lines += ` ${a[op.aIndex!]}\n`;
      } else if (op.tag === "del") {
        if (aStart < 0) aStart = op.aIndex!;
        aCount++;
        lines += `-${a[op.aIndex!]}\n`;
      } else {
        if (bStart < 0) bStart = op.bIndex!;
        bCount++;
        lines += `+${b[op.bIndex!]}\n`;
      }
    }
    // 1-based line numbers; an empty side is reported as start 0 per unified-diff convention.
    const aHeader = aCount === 0 ? `${aStart + 0},0` : `${aStart + 1},${aCount}`;
    const bHeader = bCount === 0 ? `${bStart + 0},0` : `${bStart + 1},${bCount}`;
    out += `@@ -${aHeader} +${bHeader} @@\n${lines}`;
  }
  return out;
}

/** Count added + removed lines in a unified diff (ignores headers and hunk markers). */
export function countChangedLines(diff: string): number {
  if (diff === "") return 0;
  let count = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+") || line.startsWith("-")) count++;
  }
  return count;
}
