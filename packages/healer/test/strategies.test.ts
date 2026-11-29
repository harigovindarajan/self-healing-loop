import { test } from "node:test";
import assert from "node:assert/strict";
import type { AriaNode } from "../src/mcp-client.js";
import {
  rankStrategies,
  generateForNode,
  patternKind,
  STRATEGY_KINDS,
  type KbStrategy,
  type StrategyKbDeps,
} from "../src/strategies.js";

function node(partial: Partial<AriaNode> & { role: string }): AriaNode {
  return { children: [], ...partial };
}

// Fake KB accessor — mirrors @shl/classifier's injected thunk; keeps tests DB-free.
function fakeKb(strategies: KbStrategy[]): StrategyKbDeps {
  return { strategies: async () => strategies };
}

test("seed ranking with an empty KB follows getByRole > getByText > getByTestId", async () => {
  const btn = node({ role: "button", name: "Save", testId: "save-btn", ref: "e1" });
  const ranked = await rankStrategies([btn]);
  assert.deepEqual(
    ranked.map((c) => c.kind),
    ["getByRole", "getByText", "getByTestId"],
  );
  // No KB wired → no candidate is KB-matched.
  assert.ok(ranked.every((c) => c.rationale.kbMatched === false));
});

test("labelable controls emit getByLabel instead of getByText", async () => {
  const textbox = node({ role: "textbox", name: "Email", testId: "email", ref: "e2" });
  const drafts = generateForNode(textbox);
  assert.deepEqual(
    drafts.map((d) => d.kind),
    ["getByRole", "getByLabel", "getByTestId"],
  );
  assert.equal(drafts[0]?.expression, "getByRole('textbox', { name: 'Email' })");
  assert.equal(drafts[1]?.expression, "getByLabel('Email')");
});

test("a proven-stable getByTestId in the KB outranks the seed-higher getByText", async () => {
  const btn = node({ role: "button", name: "Save", testId: "save-btn", ref: "e1" });
  // Strong, non-demoted testid strategy + a weak role strategy. The testid boost should lift it
  // above getByText (seed: getByText=4 > getByTestId=3), while getByRole stays on top.
  const kb = fakeKb([
    { pattern: "data-testid prefix=save", stabilityScore: 0.99, demoted: false },
    { pattern: "getByRole(button, name)", stabilityScore: 0.1, demoted: false },
  ]);
  const ranked = await rankStrategies([btn], kb);
  assert.deepEqual(
    ranked.map((c) => c.kind),
    ["getByTestId", "getByRole", "getByText"],
  );
  const testid = ranked[0];
  assert.equal(testid?.rationale.kbMatched, true);
  assert.equal(testid?.rationale.kbStabilityScore, 0.99);
});

test("a demoted KB strategy penalises its candidate below the seed floor", async () => {
  const btn = node({ role: "button", name: "Save", testId: "save-btn", ref: "e1" });
  // getByRole demoted hard → it should fall behind getByText and getByTestId despite top seed rank.
  const kb = fakeKb([{ pattern: "getByRole(button, name)", stabilityScore: 0.9, demoted: true }]);
  const ranked = await rankStrategies([btn], kb);
  assert.equal(ranked.at(-1)?.kind, "getByRole");
  assert.equal(ranked.at(-1)?.rationale.kbDemoted, true);
});

test("ranking is deterministic and stable across nodes (document then seed order on ties)", async () => {
  const a = node({ role: "button", name: "Alpha", ref: "e1" });
  const b = node({ role: "button", name: "Beta", ref: "e2" });
  const ranked = await rankStrategies([a, b]); // empty KB → pure seed weights, with ties
  // Both getByRole candidates tie on score; Alpha (document order) comes first.
  const roles = ranked.filter((c) => c.kind === "getByRole");
  assert.deepEqual(roles.map((c) => c.node.ref), ["e1", "e2"]);
  // getByRole (weight 6) all precede getByText (weight 4).
  const firstText = ranked.findIndex((c) => c.kind === "getByText");
  const lastRole = ranked.map((c) => c.kind).lastIndexOf("getByRole");
  assert.ok(lastRole < firstText);
});

test("KB load failure degrades to seed-only ranking (never throws)", async () => {
  const btn = node({ role: "button", name: "Save", testId: "x", ref: "e1" });
  const throwingKb: StrategyKbDeps = {
    strategies: async () => {
      throw new Error("connection refused");
    },
  };
  const ranked = await rankStrategies([btn], throwingKb);
  assert.deepEqual(ranked.map((c) => c.kind), ["getByRole", "getByText", "getByTestId"]);
  assert.ok(ranked.every((c) => c.rationale.kbMatched === false));
});

test("no KB deps at all still ranks by seed", async () => {
  const btn = node({ role: "link", name: "Help", ref: "e3" });
  const ranked = await rankStrategies([btn]);
  assert.deepEqual(ranked.map((c) => c.kind), ["getByRole", "getByText"]);
});

test("kbBoostWeight is injected config, not a hidden constant", async () => {
  const btn = node({ role: "button", name: "Save", testId: "save-btn", ref: "e1" });
  const kb = fakeKb([{ pattern: "data-testid prefix=save", stabilityScore: 1, demoted: false }]);
  // With a tiny boost weight the testid cannot overtake getByText/getByRole seed weights.
  const weak = await rankStrategies([btn], kb, { kbBoostWeight: 0.5 });
  assert.deepEqual(weak.map((c) => c.kind), ["getByRole", "getByText", "getByTestId"]);
  // With a large boost weight it leaps to the top.
  const strong = await rankStrategies([btn], kb, { kbBoostWeight: 100 });
  assert.equal(strong[0]?.kind, "getByTestId");
});

test("generateForNode escapes single quotes in accessible names", () => {
  const drafts = generateForNode(node({ role: "button", name: "It's me" }));
  assert.equal(drafts[0]?.expression, "getByRole('button', { name: 'It\\'s me' })");
});

test("patternKind maps KB pattern strings to strategy families", () => {
  assert.equal(patternKind("getByRole(button, name)"), "getByRole");
  assert.equal(patternKind("getByLabel(Email)"), "getByLabel");
  assert.equal(patternKind("getByText(Save)"), "getByText");
  assert.equal(patternKind("data-testid prefix=qa-"), "getByTestId");
  assert.equal(patternKind("//div[@id]"), "xpath");
  assert.equal(patternKind(".some-css"), "css");
  assert.equal(patternKind("nonsense"), undefined);
});

test("STRATEGY_KINDS encodes the seed hierarchy order", () => {
  assert.deepEqual(STRATEGY_KINDS, [
    "getByRole",
    "getByLabel",
    "getByText",
    "getByTestId",
    "css",
    "xpath",
  ]);
});
