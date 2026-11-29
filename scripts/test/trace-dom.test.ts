import { test } from "node:test";
import assert from "node:assert/strict";
import { aboutOtherHost, frameSnapshots, lastSnapshot, resolveSnapshot, toDomElements, toHtml } from "../trace-dom.js";
import { findCall } from "../locator-chain.js";

// Two snapshots of one frame, the second reusing the first's <ul> subtree by reference, as
// Playwright's trace writes them: [[snapshotsAgo, postOrderIndex]].
const FIRST = ["HTML", {}, ["BODY", {}, ["UL", { id: "list" }, ["LI", {}, "one"], ["LI", {}, "two"]]]];
// post-order of FIRST: "one"(0) LI(1) "two"(2) LI(3) UL(4) BODY(5) HTML(6)
const SECOND = ["HTML", {}, ["BODY", { class: "done" }, [[1, 4]], ["DIV", { "data-ui-element": "resultStat", __playwright_scroll_top_: "0" }, "wpm"]]];

test("resolveSnapshot: subtree references resolve into the earlier snapshot's post-order nodes", () => {
  const root = resolveSnapshot([FIRST, SECOND] as never, 1)!;
  const els = toDomElements(root);
  assert.deepEqual(
    els.map((e) => e.tag),
    ["html", "body", "ul", "li", "li", "div"],
  );
  assert.equal(els[3]!.text, "one");
  assert.equal(els[2]!.parent, 1, "parent links index the flattened array");
  assert.deepEqual(els[5]!.attrs, { "data-ui-element": "resultStat" }, "Playwright's own attributes are dropped");
});

test("lastSnapshot: the last main-frame snapshot on the origin, resolved within its own frame", () => {
  const trace = [
    { type: "frame-snapshot", snapshot: { frameId: "f1", frameUrl: "https://app.test/", isMainFrame: true, html: FIRST } },
    { type: "frame-snapshot", snapshot: { frameId: "ad", frameUrl: "https://ads.test/x", isMainFrame: false, html: ["HTML", {}] } },
    { type: "frame-snapshot", snapshot: { frameId: "f1", frameUrl: "https://app.test/result", isMainFrame: true, html: SECOND } },
    { type: "frame-snapshot", snapshot: { frameId: "ad", frameUrl: "https://ads.test/y", isMainFrame: false, html: ["HTML", {}] } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  const dom = lastSnapshot(frameSnapshots(trace + "\n{truncated"), "https://app.test")!;
  assert.equal(dom.url, "https://app.test/result");
  assert.equal(toDomElements(dom.root).filter((e) => e.tag === "li").length, 2);
});

test("toHtml: static, escaped markup without scripts", () => {
  const root = resolveSnapshot([["HTML", {}, ["BODY", {}, ["SCRIPT", {}, "boot()"], ["P", { title: 'a "b"' }, "1 < 2"]]]] as never, 0)!;
  assert.equal(toHtml(root), `<!doctype html><html><body><p title="a &quot;b&quot;">1 &lt; 2</p></body></html>`);
});

test("findCall: a getBy* chain link in POM source, quote style and spacing aside", () => {
  const pom = `get restartButton(): Locator {\n    return this.page.getByRole("button", {\n      name: "Restart Test",\n    });\n  }`;
  assert.ok(findCall(pom, "getByRole('button', { name: 'Restart Test' })") > 0);
  assert.equal(findCall(pom, "getByRole('link', { name: 'Restart Test' })"), -1);
  assert.equal(findCall(pom, "#restartTestButton"), -1, "only call-form locators");
});

test("aboutOtherHost: errors about another origin's resource are out of scope; app crashes stay", () => {
  const app = "https://monkeytype.com";
  assert.equal(aboutOtherHost("Could not fetch configuration: Failed to fetch (api.monkeytype.com)", app), true);
  assert.equal(aboutOtherHost("Error fetching JSON: https://api.github.com/repos/x", app), true);
  assert.equal(aboutOtherHost("Failed to load https://monkeytype.com/languages/english.json", app), false);
  assert.equal(aboutOtherHost("Integrity check failed. Try refreshing the page.", app), false);
  assert.equal(aboutOtherHost("root.querySelectorAll is not a function", app), false);
});
