import { test } from "node:test";
import assert from "node:assert/strict";
import { attributeBreak, extractChain, prefixes, segmentSelector, splitChain } from "../locator-chain.js";
import { extractLocator } from "../real-suite.js";

// Real messages from the monkeytype-e2e drift runs (ANSI included, as Playwright writes them).
const CONFIG_BAR =
  "TimeoutError: locator.click: Timeout 15000ms exceeded.\nCall log:\n\u001b[2m  - waiting for locator('[data-ui-element=\"testConfig\"]').getByRole('button').filter({ hasText: /^words$/ })\u001b[22m\n";
const NAV =
  "TimeoutError: locator.click: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator('nav').first().locator('[data-nav-item=\"about\"]')\n";
const ASSERTION =
  "Error: expect(locator).toBeVisible() failed\n\nLocator: locator('#pageAbout')\nExpected: visible\nTimeout: 10000ms\nError: element(s) not found\n";
const URL_ASSERTION = "Error: expect(page).toHaveURL(expected) failed\n\nExpected pattern: /\\/leaderboards$/\n";

test("extractChain: the full chain from an action call log, ANSI stripped, trailing text dropped", () => {
  assert.equal(
    extractChain(CONFIG_BAR),
    "locator('[data-ui-element=\"testConfig\"]').getByRole('button').filter({ hasText: /^words$/ })",
  );
  assert.equal(extractChain("  - waiting for locator('#result') to be visible"), "locator('#result')");
});

test("extractChain: falls back to a web-first assertion's Locator line; none for a URL assertion", () => {
  assert.equal(extractChain(ASSERTION), "locator('#pageAbout')");
  assert.equal(extractChain(URL_ASSERTION), undefined);
});

test("splitChain: quotes, nested brackets and regex literals (with ')' inside) stay in one segment", () => {
  const segs = splitChain("locator('a[x=\")\"]').filter({ hasText: /^(a|b)\\)$/ }).nth(2).getByText('x.y(z)')");
  assert.deepEqual(
    segs.map((s) => s.method),
    ["locator", "filter", "nth", "getByText"],
  );
  assert.equal(segs[0]!.args, "'a[x=\")\"]'");
  assert.equal(segs[1]!.args, "{ hasText: /^(a|b)\\)$/ }");
});

test("splitChain: stops at a method outside the locator whitelist", () => {
  assert.deepEqual(
    splitChain("locator('#a').evaluate(() => 1)").map((s) => s.method),
    ["locator"],
  );
});

test("prefixes + segmentSelector: what the probe evaluates and what the POM contains", () => {
  const segs = splitChain(extractChain(NAV)!);
  assert.deepEqual(prefixes(segs), [
    "locator('nav')",
    "locator('nav').first()",
    "locator('nav').first().locator('[data-nav-item=\"about\"]')",
  ]);
  assert.equal(segmentSelector(segs[2]!), '[data-nav-item="about"]');
  assert.equal(segmentSelector(splitChain("getByRole('button', { name: 'X' })")[0]!), "getByRole('button', { name: 'X' })");
});

test("attributeBreak: the first prefix matching nothing is the break, not the last segment", () => {
  const segs = splitChain(extractChain(CONFIG_BAR)!);
  const a = attributeBreak(segs, [0, 0, 0])!;
  assert.equal(a.index, 0);
  assert.equal(a.selector, '[data-ui-element="testConfig"]');

  const nav = attributeBreak(splitChain(extractChain(NAV)!), [1, 1, 0])!;
  assert.equal(nav.selector, '[data-nav-item="about"]');
});

test("attributeBreak: a zero on first()/nth() is blamed on the segment it narrows; all-present is not drift", () => {
  const segs = splitChain("locator('.row').locator('.cell').first()");
  assert.equal(attributeBreak(segs, [3, 0, 0])!.selector, ".cell");
  assert.equal(attributeBreak(segs, [3, 2, 1]), undefined);
});

test("extractLocator (static): bare selector of the first segment, even with quotes inside it", () => {
  // The old regex skipped selectors containing quotes and fell through to getByRole('button').
  assert.equal(extractLocator(CONFIG_BAR), '[data-ui-element="testConfig"]');
  assert.equal(extractLocator(ASSERTION), "#pageAbout");
  assert.equal(extractLocator(URL_ASSERTION), undefined);
});
