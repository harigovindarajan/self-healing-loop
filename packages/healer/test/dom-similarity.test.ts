// DOM-similarity candidates — offline: the live-DOM snapshot is a fixture, the runner a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  domCandidates,
  literalValues,
  SOLE_UNEXPLAINED_SCORE,
  parseHookSelector,
  tokens,
  valueSimilarity,
  type DomElement,
} from "../src/dom-similarity.js";
import { applyTemplateRemap, inMemoryProject, PomEditError } from "../src/pom-editor.js";
import { heal, type HealDeps, type HealInput, type RerunRequest } from "../src/heal.js";
import type { McpTransport } from "../src/mcp-client.js";

const el = (tag: string, attrs: Record<string, string>): DomElement => ({ tag, attrs });

// A slice of monkeytype's DOM after the `test-config-bar` and `page-about` drifts.
const DOM: DomElement[] = [
  el("div", { id: "app" }),
  el("div", { "data-ui-element": "testConfigBar", class: "row" }),
  el("div", { "data-ui-element": "testConfigItem" }),
  el("div", { "data-ui-element": "testConfigItem" }),
  el("div", { "data-ui-element": "accountMenu" }),
  el("div", { id: "aboutPage", class: "page pageAbout-old full-width" }),
  el("div", { id: "pageSettings", class: "page" }),
];

test("parseHookSelector: id, class, quoted attribute, tag-qualified; complex selectors are not hooks", () => {
  assert.deepEqual(parseHookSelector("#pageAbout"), { tag: undefined, attr: "id", value: "pageAbout", form: "id" });
  assert.deepEqual(parseHookSelector(".row"), { tag: undefined, attr: "class", value: "row", form: "class" });
  assert.deepEqual(parseHookSelector(`[data-ui-element="testConfig"]`), {
    tag: undefined,
    attr: "data-ui-element",
    value: "testConfig",
    form: "attr",
  });
  assert.equal(parseHookSelector(`nav[data-nav-item='about']`)?.tag, "nav");
  assert.equal(parseHookSelector("nav .item"), undefined);
  assert.equal(parseHookSelector("getByRole('button')"), undefined);
});

test("tokens + valueSimilarity: camel/kebab tokens; reordered and extended names score high, unrelated low", () => {
  assert.deepEqual(tokens("testConfigBar"), ["test", "config", "bar"]);
  assert.deepEqual(tokens("nav-item_2"), ["nav", "item", "2"]);
  assert.ok(valueSimilarity("pageAbout", "aboutPage") >= 0.8);
  assert.ok(valueSimilarity("testConfig", "testConfigBar") > valueSimilarity("testConfig", "testConfigItem") - 1e-9);
  assert.ok(valueSimilarity("testConfig", "accountMenu") < 0.5);
});

test("domCandidates: an attribute-hook rename ranks the renamed element first, unique before repeated", () => {
  const c = domCandidates(`[data-ui-element="testConfig"]`, DOM);
  assert.equal(c[0]!.selector, `[data-ui-element="testConfigBar"]`);
  assert.equal(c[0]!.expression, `locator('[data-ui-element="testConfigBar"]')`);
  assert.equal(c[0]!.matches, 1);
  assert.ok(c.every((x) => !x.selector.includes("accountMenu")));
});

test("domCandidates: an id rename (pageAbout → aboutPage) is found; unrelated ids are not", () => {
  const c = domCandidates("#pageAbout", DOM);
  assert.equal(c[0]!.selector, "#aboutPage");
  assert.ok(!c.some((x) => x.selector === "#app"));
});

test("domCandidates: nothing when the old hook is still on the page, or the selector is not a hook", () => {
  assert.deepEqual(domCandidates("#pageSettings", DOM), []);
  assert.deepEqual(domCandidates("nav .item", DOM), []);
  assert.deepEqual(domCandidates(`[data-missing="x"]`, DOM), []);
});

// ── heal() integration: the DOM candidate leads and is accepted through the same 3× rerun ──

const POM = `import type { Page, Locator } from "@playwright/test";

export class TestConfig {
  readonly root: Locator;

  constructor(page: Page) {
    this.root = page.locator('[data-ui-element="testConfig"]');
  }
}
`;
const emptyAria: McpTransport = { callTool: async () => ({ structuredContent: { nodes: [] } }) };
const input: HealInput = {
  target: {
    testId: "test-config.spec.ts > words mode",
    specFile: "test-config.spec.ts",
    pomPath: "src/components/test-config.component.ts",
    pomProperty: "root",
    originalLocator: `[data-ui-element="testConfig"]`,
    ariaTarget: { name: "root" },
  },
  bucket: "locator-drift",
  confidence: 0.7,
  traceId: "t1",
  pomText: POM,
};
const layer = { roots: ["src/"] };

function deps(passes: (diff: string, mode: RerunRequest["mode"]) => boolean): HealDeps & { calls: RerunRequest[] } {
  const calls: RerunRequest[] = [];
  return {
    calls,
    transport: emptyAria,
    runner: { run: async (r) => (calls.push(r), { passed: passes(r.diff, r.mode) }) },
    patchWriter: { write: async (id) => `heals/${id}.patch` },
    dom: { elements: async () => DOM },
    editableLayer: layer,
  };
}

test("heal: with no ARIA candidates, the live-DOM rename is tried first and accepted (source dom)", async () => {
  const d = deps((diff, mode) => mode === "patched" && diff.includes("testConfigBar"));
  const r = await heal(input, d);
  assert.equal(r.accepted, true, r.healOutcome.note);
  assert.equal(r.iterations[0]!.source, "dom");
  assert.equal(r.iterations[0]!.candidate, `locator('[data-ui-element="testConfigBar"]')`);
  assert.match(r.diff!, /^\+\s+this\.root = page\.locator\('\[data-ui-element="testConfigBar"\]'\);$/m);
  assert.equal(r.provenance.model, "dom-similarity");
  // No prompt, but the audit row still gets a stable hash of the decision inputs.
  assert.match(r.provenance.promptHash, /^[0-9a-f]{64}$/);
  assert.equal((await heal(input, deps((diff, mode) => mode === "patched" && diff.includes("testConfigBar")))).provenance.promptHash, r.provenance.promptHash);
  assert.equal(r.healOutcome.note, "shadow patch root via dom");
});

test("heal: a DOM candidate that greens the CLEAN app is still refused (masking guard unchanged)", async () => {
  const r = await heal(input, deps(() => true));
  assert.equal(r.accepted, false);
  assert.equal(r.masksBug, true);
});

test("heal: a throwing DOM snapshot degrades to no DOM candidates", async () => {
  const d = deps(() => true);
  d.dom = { elements: async () => Promise.reject(new Error("browser gone")) };
  const r = await heal(input, d);
  assert.equal(r.accepted, false);
  assert.equal(r.healOutcome.note, "no candidates");
});

// ── sole-unexplained renames + parameterised (template) selectors: nav-about (about → info) ──

const NAV_POM = `import type { Locator, Page } from '@playwright/test';

/** Stable values rendered by monkeytype's top navigation. */
export type NavItem = 'test' | 'leaderboards' | 'about' | 'settings' | 'alerts' | 'login';

export class Nav {
  readonly root: Locator;

  constructor(private readonly page: Page) {
    this.root = page.locator('nav').first();
  }

  item(item: NavItem): Locator {
    return this.root.locator(\`[data-nav-item="\${item}"]\`);
  }
}
`;
const NAV_DOM = ["test", "leaderboards", "info", "settings", "alerts", "login"].map((v) =>
  el("a", { "data-nav-item": v }),
);

test("literalValues: values named in string literals, not in comments", () => {
  const v = literalValues(NAV_POM);
  for (const x of ["test", "about", "login", "nav", "data-nav-item"]) assert.ok(v.has(x), x);
  assert.ok(!v.has("monkeytype"), "comment words are not hook values");
  assert.ok(!v.has("info"));
});

test("domCandidates: a rename sharing no tokens is proposed only as the SOLE value the POM doesn't name", () => {
  const known = literalValues(NAV_POM);
  assert.deepEqual(domCandidates(`[data-nav-item="about"]`, NAV_DOM), [], "no similarity, no POM evidence → nothing");
  const c = domCandidates(`[data-nav-item="about"]`, NAV_DOM, { knownValues: known });
  assert.equal(c.length, 1);
  assert.equal(c[0]!.value, "info");
  assert.equal(c[0]!.reason, "sole-unexplained");
  assert.equal(c[0]!.score, SOLE_UNEXPLAINED_SCORE);
  // Two unexplained values are ambiguous → nothing.
  const two = [...NAV_DOM, el("a", { "data-nav-item": "help" })];
  assert.deepEqual(domCandidates(`[data-nav-item="about"]`, two, { knownValues: known }), []);
});

test("applyTemplateRemap: one placeholder value remapped inside the POM method; callers untouched", () => {
  const r = applyTemplateRemap(
    inMemoryProject("src/components/nav.component.ts", NAV_POM),
    { filePath: "src/components/nav.component.ts", property: "item" },
    { from: "about", to: "info" },
    layer,
  );
  assert.match(r.diff, /^\+\s+return this\.root\.locator\(`\[data-nav-item="\$\{item === 'about' \? 'info' : item\}"\]`\);$/m);
  assert.equal(r.changedLines, 2);
  // A second remap on the already-remapped placeholder parenthesises the earlier one.
  const again = applyTemplateRemap(
    inMemoryProject("src/components/nav.component.ts", r.newText),
    { filePath: "src/components/nav.component.ts", property: "item" },
    { from: "login", to: "signin" },
    layer,
  );
  assert.match(again.newText, /\$\{\(item === 'about' \? 'info' : item\) === 'login' \? 'signin' : \(item === 'about' \? 'info' : item\)\}/);
});

test("applyTemplateRemap: refuses specs, missing methods and methods without a single-placeholder template", () => {
  const p = (path: string, text = NAV_POM) => inMemoryProject(path, text);
  assert.throws(
    () => applyTemplateRemap(p("src/components/nav.spec.ts"), { filePath: "src/components/nav.spec.ts", property: "item" }, { from: "a", to: "b" }, layer),
    (e: unknown) => e instanceof PomEditError && e.code === "IS_SPEC",
  );
  const f = "src/components/nav.component.ts";
  assert.throws(() => applyTemplateRemap(p(f), { filePath: f, property: "nope" }, { from: "a", to: "b" }, layer), /no method or getter/);
  const noTemplate = NAV_POM.replace("\`[data-nav-item=\"\${item}\"]\`", "'[data-nav-item]'");
  assert.throws(() => applyTemplateRemap(p(f, noTemplate), { filePath: f, property: "item" }, { from: "a", to: "b" }, layer), /found 0/);
});

test("heal: a parameterised nav selector heals via the sole-unexplained value as a template remap", async () => {
  const navInput: HealInput = {
    target: {
      testId: "navigation.spec.ts > deep link",
      specFile: "navigation.spec.ts",
      pomPath: "src/components/nav.component.ts",
      pomProperty: "item",
      originalLocator: `[data-nav-item="about"]`,
      template: { from: "about" },
    },
    bucket: "locator-drift",
    confidence: 0.7,
    traceId: "t2",
    pomText: NAV_POM,
  };
  const d = deps((diff, mode) => mode === "patched" && diff.includes("'about' ? 'info'"));
  d.dom = { elements: async () => NAV_DOM };
  const r = await heal(navInput, d);
  assert.equal(r.accepted, true, r.healOutcome.note);
  assert.equal(r.iterations[0]!.source, "dom");
  assert.equal(r.iterations[0]!.candidate, `locator('[data-nav-item="info"]')`);
  assert.ok(r.diff!.includes("src/components/nav.component.ts"));
});
