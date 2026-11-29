import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyLocatorEdit,
  assertEditablePomPath,
  countChangedLines,
  DEFAULT_EDITABLE_LAYER,
  type EditableLayer,
  inMemoryProject,
  MAX_DIFF_LINES,
  PomEditError,
  unifiedDiff,
} from "../src/pom-editor.js";

// A fixture POM that mirrors the real apps/sandbox/tests/poms shape: locators are class
// properties assigned `this.x = page.locator(...)` in the constructor. Kept in-memory so the
// test never touches the real repo.
const POM_PATH = "apps/sandbox/tests/poms/TypingTestPage.ts";
const POM_FIXTURE = `import type { Page, Locator } from "@playwright/test";

export class TypingTestPage {
  readonly page: Page;
  readonly words: Locator;
  readonly result: Locator;
  readonly restartButton: Locator;

  constructor(page: Page) {
    this.page = page;
    this.words = page.locator("#words .word");
    this.result = page.locator("#result");
    this.restartButton = page.locator("#restartTestButton");
  }

  async goto(): Promise<void> {
    await this.page.goto("/");
  }
}
`;

test("applies a candidate locator to the right POM property only", () => {
  const project = inMemoryProject(POM_PATH, POM_FIXTURE);
  const result = applyLocatorEdit(
    project,
    { filePath: POM_PATH, property: "restartButton" },
    { expression: `getByRole("button", { name: "Next test" })` },
  );

  // The targeted line is rewritten...
  assert.match(
    result.newText,
    /this\.restartButton = page\.getByRole\("button", \{ name: "Next test" \}\);/,
  );
  // ...and nothing else moved (the other two locators are byte-for-byte intact).
  assert.match(result.newText, /this\.words = page\.locator\("#words \.word"\);/);
  assert.match(result.newText, /this\.result = page\.locator\("#result"\);/);

  // Provenance for the audit trail: old→new, receiver preserved.
  assert.equal(result.change.property, "restartButton");
  assert.equal(result.change.before, `page.locator("#restartTestButton")`);
  assert.equal(result.change.after, `page.getByRole("button", { name: "Next test" })`);
});

test("a single-locator swap is well under the diff cap and within it", () => {
  const project = inMemoryProject(POM_PATH, POM_FIXTURE);
  const result = applyLocatorEdit(
    project,
    { filePath: POM_PATH, property: "words" },
    { expression: `getByTestId("words")` },
  );

  // One line changed each side = 2 changed lines, comfortably <= 20.
  assert.equal(result.changedLines, 2);
  assert.ok(result.changedLines <= MAX_DIFF_LINES);
  assert.equal(result.withinCap, true);
});

test("produces a correct unified diff (exactly the one locator line, both sides)", () => {
  const project = inMemoryProject(POM_PATH, POM_FIXTURE);
  const result = applyLocatorEdit(
    project,
    { filePath: POM_PATH, property: "result" },
    { expression: `getByTestId("result")` },
  );

  const diff = result.diff;
  // git-style headers naming the same POM path on both sides.
  assert.ok(diff.startsWith(`--- a/${POM_PATH}\n+++ b/${POM_PATH}\n`));
  assert.match(diff, /^@@ /m);
  // Exactly the old line is removed and the new line added.
  assert.match(diff, /^-\s+this\.result = page\.locator\("#result"\);$/m);
  assert.match(diff, /^\+\s+this\.result = page\.getByTestId\("result"\);$/m);
  // The untouched neighbour appears as context (1 unified-diff space + the source's 4-space
  // indent), not as a change (no +/- prefix).
  assert.match(diff, /^ {5}this\.words = page\.locator\("#words \.word"\);$/m);

  // The reported count matches an independent recount of the rendered diff.
  assert.equal(result.changedLines, countChangedLines(diff));
  assert.equal(result.changedLines, 2);
});

test("REFUSES to edit a spec/test file (locator lives in product/spec, not the POM)", () => {
  const specPath = "apps/sandbox/tests/typing.spec.ts";
  const project = inMemoryProject(specPath, `import { test } from "@playwright/test";\n`);

  assert.throws(
    () =>
      applyLocatorEdit(
        project,
        { filePath: specPath, property: "words" },
        { expression: `getByTestId("words")` },
      ),
    (err: unknown) => err instanceof PomEditError && err.code === "IS_SPEC",
  );
});

test("REFUSES to edit product code (outside the tests/ tree)", () => {
  const productPath = "apps/sandbox/src/components/Words.ts";
  const project = inMemoryProject(productPath, `export const Words = () => null;\n`);

  assert.throws(
    () =>
      applyLocatorEdit(
        project,
        { filePath: productPath, property: "words" },
        { expression: `getByTestId("words")` },
      ),
    (err: unknown) => err instanceof PomEditError && err.code === "IS_PRODUCT",
  );
});

test("REFUSES a file inside tests/ but outside the poms/support layer", () => {
  assert.throws(
    () => assertEditablePomPath("apps/sandbox/tests/helpers/data.ts"),
    (err: unknown) => err instanceof PomEditError && err.code === "NOT_POM",
  );
  // support/ IS allowed.
  assert.doesNotThrow(() => assertEditablePomPath("apps/sandbox/tests/support/fixtures.ts"));
  // poms/ IS allowed.
  assert.doesNotThrow(() => assertEditablePomPath("apps/sandbox/tests/poms/SettingsPage.ts"));
});

test("the guard is platform-independent (Windows-style separators)", () => {
  assert.throws(
    () => assertEditablePomPath("apps\\sandbox\\tests\\typing.spec.ts"),
    (err: unknown) => err instanceof PomEditError && err.code === "IS_SPEC",
  );
  assert.doesNotThrow(() =>
    assertEditablePomPath("apps\\sandbox\\tests\\poms\\TypingTestPage.ts"),
  );
});

test("throws TARGET_NOT_FOUND for an unknown property", () => {
  const project = inMemoryProject(POM_PATH, POM_FIXTURE);
  assert.throws(
    () =>
      applyLocatorEdit(
        project,
        { filePath: POM_PATH, property: "doesNotExist" },
        { expression: `getByTestId("x")` },
      ),
    (err: unknown) => err instanceof PomEditError && err.code === "TARGET_NOT_FOUND",
  );
});

test("throws FILE_NOT_FOUND when the path is editable but absent from the project", () => {
  const project = inMemoryProject(POM_PATH, POM_FIXTURE);
  assert.throws(
    () =>
      applyLocatorEdit(
        project,
        { filePath: "apps/sandbox/tests/poms/Missing.ts", property: "words" },
        { expression: `getByTestId("x")` },
      ),
    (err: unknown) => err instanceof PomEditError && err.code === "FILE_NOT_FOUND",
  );
});

test("preserves a `this.page` receiver when replacing the call", () => {
  const path = "apps/sandbox/tests/poms/SettingsPage.ts";
  const fixture = `import type { Page, Locator } from "@playwright/test";

export class SettingsPage {
  readonly bar: Locator;
  constructor(public page: Page) {
    this.bar = this.page.locator('[data-ui-element="testConfig"]');
  }
}
`;
  const project = inMemoryProject(path, fixture);
  const result = applyLocatorEdit(
    project,
    { filePath: path, property: "bar" },
    { expression: `getByTestId("testConfig")` },
  );
  assert.match(result.newText, /this\.bar = this\.page\.getByTestId\("testConfig"\);/);
  assert.equal(result.change.before, `this.page.locator('[data-ui-element="testConfig"]')`);
  assert.equal(result.change.after, `this.page.getByTestId("testConfig")`);
});

test("unifiedDiff returns empty string and zero count when nothing changed", () => {
  const text = "a\nb\nc\n";
  assert.equal(unifiedDiff("x.ts", text, text), "");
  assert.equal(countChangedLines(""), 0);
});

// ── Generalisation: getter-style POMs (the playwright-e2e shape) ──────────────────────────────────
// The sandbox assigns locators in the constructor; the real e2e suite exposes them as getters:
//   get restartButton(): Locator { return this.page.locator("#restartButton"); }
// A repo whose POMs live under src/pages/ injects that as its editable layer.

const E2E_LAYER: EditableLayer = { roots: ["src/pages/", "src/components/"] };
const E2E_POM_PATH = "playwright-e2e/src/pages/test.page.ts";
const E2E_POM_FIXTURE = `import type { Locator, Page } from "@playwright/test";

export class TestPage {
  constructor(protected readonly page: Page) {}

  get wordsContainer(): Locator {
    return this.page.locator("#words");
  }

  get restartButton(): Locator {
    return this.page.locator("#restartButton");
  }
}
`;

test("edits a getter-style locator (e2e shape) under an injected src/pages layer", () => {
  const project = inMemoryProject(E2E_POM_PATH, E2E_POM_FIXTURE);
  const result = applyLocatorEdit(
    project,
    { filePath: E2E_POM_PATH, property: "restartButton" },
    { expression: `getByRole("button", { name: "Restart Test" })` },
    E2E_LAYER,
  );

  // The getter's return is rewritten; the receiver (this.page) is preserved.
  assert.match(
    result.newText,
    /return this\.page\.getByRole\("button", \{ name: "Restart Test" \}\);/,
  );
  // The sibling getter is byte-for-byte intact.
  assert.match(result.newText, /return this\.page\.locator\("#words"\);/);

  assert.equal(result.change.property, "restartButton");
  assert.equal(result.change.before, `this.page.locator("#restartButton")`);
  assert.equal(result.change.after, `this.page.getByRole("button", { name: "Restart Test" })`);
  assert.equal(result.changedLines, 2);
  assert.equal(result.withinCap, true);
});

test("injected POM layer admits src/pages but still refuses specs and product code", () => {
  // The e2e POM is editable under its own layer...
  assert.doesNotThrow(() => assertEditablePomPath(E2E_POM_PATH, E2E_LAYER));
  // ...a spec is NEVER editable, even under the e2e layer...
  assert.throws(
    () => assertEditablePomPath("playwright-e2e/src/specs/typing.spec.ts", E2E_LAYER),
    (err: unknown) => err instanceof PomEditError && err.code === "IS_SPEC",
  );
  // ...and non-POM product code under src/ is still refused.
  assert.throws(
    () => assertEditablePomPath("playwright-e2e/src/config/env.ts", E2E_LAYER),
    (err: unknown) => err instanceof PomEditError && err.code === "IS_PRODUCT",
  );
});

test("the default editable layer is unchanged (sandbox tests/{poms,support}/)", () => {
  assert.deepEqual(DEFAULT_EDITABLE_LAYER.roots, ["tests/poms/", "tests/support/"]);
  // A src/pages getter POM is NOT editable under the default layer (only under an injected one).
  assert.throws(
    () => assertEditablePomPath(E2E_POM_PATH),
    (err: unknown) => err instanceof PomEditError && err.code === "IS_PRODUCT",
  );
});
