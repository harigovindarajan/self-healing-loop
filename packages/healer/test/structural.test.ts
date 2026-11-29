// Copy-change and structural-drift candidates (textCandidates, anchoredCandidates) and the template
// rewrite they feed — offline: the DOM is a fixture, the runner a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  anchoredCandidates,
  parseTextLocator,
  selectorValues,
  textCandidates,
  valueSimilarity,
  type DomElement,
} from "../src/dom-similarity.js";
import { applyTemplateRewrite, inMemoryProject, PomEditError } from "../src/pom-editor.js";
import { heal, type HealDeps, type HealInput, type RerunRequest } from "../src/heal.js";
import type { McpTransport } from "../src/mcp-client.js";

/** Build a DomElement[] tree from nested [tag, attrs, text?, children?] tuples (parent links set). */
type Spec = [string, Record<string, string>, string?, Spec[]?];
function tree(spec: Spec): DomElement[] {
  const out: DomElement[] = [];
  const walk = ([tag, attrs, text, kids]: Spec, parent?: number): void => {
    const i = out.length;
    out.push({ tag, attrs, ...(text ? { text } : {}), ...(parent !== undefined ? { parent } : {}) });
    for (const k of kids ?? []) walk(k, i);
  };
  walk(spec);
  return out;
}

const stat = (label: string, value: string): Spec => [
  "div",
  { "data-ui-element": "resultStat" },
  undefined,
  [
    ["div", {}, undefined, [["div", {}, label]]],
    ["div", { "data-ui-element": "resultStatValue", "data-balloon-pos": "up" }, value],
  ],
];

// monkeytype's result panel after the refactor: no `.group.<name>` classes, stats told apart by label.
const RESULT = tree([
  "div",
  { id: "result" },
  undefined,
  [stat("wpm", "438"), stat("acc", "100%"), stat("raw", "440"), ["button", { "data-ui-element": "button" }, "raw"]],
]);

test("valueSimilarity: a plural rename scores like the same name", () => {
  assert.ok(valueSimilarity("leaderboardTable", "leaderboardsTable") >= 0.8);
  assert.ok(valueSimilarity("pageAbout", "pageTest") < 0.5);
  assert.ok(valueSimilarity("class", "glass") < 0.5, "a double s is not a plural");
});

test("parseTextLocator: plain and exact getByText; anything else is not a text locator", () => {
  assert.deepEqual(parseTextLocator(`getByText('bug report or feature request')`), { text: "bug report or feature request", exact: false });
  assert.deepEqual(parseTextLocator(`getByText("it's", { exact: true })`), { text: "it's", exact: true });
  assert.equal(parseTextLocator(`getByRole('button')`), undefined);
});

test("textCandidates: a copy edit is found by word similarity; unrelated copy is not", () => {
  const dom = tree([
    "div",
    { id: "pageAbout" },
    undefined,
    [
      ["h3", {}, "bug report / feature request"],
      ["h3", {}, "keybinds"],
      ["p", {}, "If you encounter a bug, or have a feature request, join the discord server."],
    ],
  ]);
  const [best, ...rest] = textCandidates(`getByText('bug report or feature request')`, dom);
  assert.equal(best?.expression, `getByText('bug report / feature request')`);
  assert.equal(best?.reason, "similar-text");
  assert.equal(rest.length, 0, "long paragraphs and unrelated headings are not proposed");
});

test("textCandidates: nothing while the old copy is still on the page", () => {
  const dom = tree(["div", {}, undefined, [["h3", {}, "bug report or feature request"], ["h3", {}, "bug report"]]]);
  assert.deepEqual(textCandidates(`getByText('bug report or feature request')`, dom), []);
});

test("textCandidates: made exact when the plain form would match several elements", () => {
  const dom = tree(["div", {}, undefined, [["h2", {}, "supporters"], ["a", {}, "Supporters"], ["a", {}, "contributors"]]]);
  const c = textCandidates(`getByText('top supporters')`, dom).find((x) => x.value === "supporters");
  assert.equal(c?.expression, `getByText('supporters', { exact: true })`);
  assert.equal(c?.matches, 1);
});

test("selectorValues: the hook values a compound selector names", () => {
  assert.deepEqual(selectorValues(`.group.wpm .bottom`), ["group", "wpm", "bottom"]);
  assert.deepEqual(selectorValues(`#a [data-x="b"]`), ["a", "b"]);
});

test("anchoredCandidates: a stat group re-found by its label, then its value part", () => {
  const [c] = anchoredCandidates(`.group.wpm .bottom`, RESULT, { anchor: "wpm" });
  assert.equal(c?.selector, `[data-ui-element="resultStat"]:has(:text-is("wpm")) [data-ui-element="resultStatValue"]`);
  assert.equal(c?.reason, "label-anchored");
  assert.equal(c?.anchor, "wpm");
});

test("anchoredCandidates: without a descendant in the old selector, the container itself", () => {
  const [c] = anchoredCandidates(`.group.acc`, RESULT, { anchor: "acc" });
  assert.equal(c?.selector, `[data-ui-element="resultStat"]:has(:text-is("acc"))`);
});

test("anchoredCandidates: no candidate for an absent or ambiguous label, or a flat snapshot", () => {
  assert.deepEqual(anchoredCandidates(`.group.burst .bottom`, RESULT, { anchor: "burst" }), []);
  // "raw" is both a stat label and a chart button's text: no single container to re-find.
  assert.deepEqual(anchoredCandidates(`.group.raw .bottom`, RESULT, { anchor: "raw" }), []);
  const flat = RESULT.map(({ tag, attrs, text }) => ({ tag, attrs, ...(text ? { text } : {}) }));
  assert.deepEqual(anchoredCandidates(`.group.wpm .bottom`, flat, { anchor: "wpm" }), []);
});

const RESULT_POM = `import type { Locator, Page } from '@playwright/test';

export class Result {
  readonly root: Locator;

  constructor(private readonly page: Page) {
    this.root = page.locator('#result');
  }

  private stat(group: string): Locator {
    return this.root.locator(\`.group.\${group} .bottom\`).first();
  }
}
`;
const POM_PATH = "src/components/result.component.ts";
const layer = { roots: ["src/"] };

test("applyTemplateRewrite: the selector's shape changes, the placeholder survives", () => {
  const r = applyTemplateRewrite(
    inMemoryProject(POM_PATH, RESULT_POM),
    { filePath: POM_PATH, property: "stat" },
    { from: "wpm", selector: `[data-ui-element="resultStat"]:has(:text-is("wpm")) [data-ui-element="resultStatValue"]` },
    layer,
  );
  assert.match(
    r.newText,
    /return this\.root\.locator\(`\[data-ui-element="resultStat"\]:has\(:text-is\("\$\{group\}"\)\) \[data-ui-element="resultStatValue"\]`\)\.first\(\);/,
  );
  assert.equal(r.changedLines, 2);
});

test("applyTemplateRewrite: refuses a selector without exactly one placeholder slot, and spec files", () => {
  const project = inMemoryProject(POM_PATH, RESULT_POM);
  assert.throws(
    () => applyTemplateRewrite(project, { filePath: POM_PATH, property: "stat" }, { from: "wpm", selector: `.x` }, layer),
    (e: unknown) => e instanceof PomEditError && e.code === "TARGET_NOT_FOUND",
  );
  const spec = inMemoryProject("src/result.spec.ts", RESULT_POM);
  assert.throws(
    () => applyTemplateRewrite(spec, { filePath: "src/result.spec.ts", property: "stat" }, { from: "a", selector: "a" }, layer),
    (e: unknown) => e instanceof PomEditError && e.code === "IS_SPEC",
  );
});

const emptyAria: McpTransport = { callTool: async () => ({ structuredContent: { nodes: [] } }) };

function deps(dom: DomElement[], passes: (diff: string, mode: RerunRequest["mode"]) => boolean): HealDeps {
  return {
    transport: emptyAria,
    runner: { run: async (r) => ({ passed: passes(r.diff, r.mode) }) },
    patchWriter: { write: async (id) => `heals/${id}.patch` },
    dom: { elements: async () => dom },
    editableLayer: layer,
  };
}

test("heal: a structural drift in a selector template heals as a template rewrite (source dom)", async () => {
  const input: HealInput = {
    target: {
      testId: "typing-test.spec.ts > results",
      specFile: "typing-test.spec.ts",
      pomPath: POM_PATH,
      pomProperty: "stat",
      originalLocator: ".group.wpm .bottom",
      template: { from: "wpm" },
    },
    bucket: "locator-drift",
    confidence: 0.7,
    traceId: "t-stat",
    pomText: RESULT_POM,
  };
  const r = await heal(input, deps(RESULT, (diff, mode) => mode === "patched" && diff.includes(":has(:text-is(\"${group}\"))")));
  assert.equal(r.accepted, true, r.healOutcome.note);
  assert.equal(r.iterations[0]!.source, "dom");
  assert.equal(r.provenance.model, "dom-similarity");
});

test("heal: a copy change heals the getter's getByText (source dom)", async () => {
  const pom = `export class AboutPage {
  get bugReportHeading(): Locator {
    return this.root.getByText('bug report or feature request');
  }
}
`;
  const dom = tree(["div", { id: "pageAbout" }, undefined, [["h3", {}, "bug report / feature request"]]]);
  const input: HealInput = {
    target: {
      testId: "pages.spec.ts > about",
      specFile: "pages.spec.ts",
      pomPath: "src/pages/about.page.ts",
      pomProperty: "bugReportHeading",
      originalLocator: "getByText('bug report or feature request')",
    },
    bucket: "locator-drift",
    confidence: 0.7,
    traceId: "t-text",
    pomText: pom,
  };
  const r = await heal(input, deps(dom, (diff, mode) => mode === "patched" && diff.includes("bug report / feature request")));
  assert.equal(r.accepted, true, r.healOutcome.note);
  assert.match(r.diff!, /^\+\s+return this\.root\.getByText\('bug report \/ feature request'\);$/m);
});
