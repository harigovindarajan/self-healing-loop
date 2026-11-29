import { test } from "node:test";
import assert from "node:assert/strict";
import { casesFor, healIsRight, matchesHealed, verifiableFirst } from "../heal-bench.js";
import type { Found } from "../real-suite.js";

const drift = { name: "test-config-bar", oldSelector: '[data-ui-element="testConfig"]', pom: "x.ts", healedSelector: '[data-ui-element="testConfigBar"]' };

test("matchesHealed: the new locator must target the healed hook; quote style and spacing don't matter", () => {
  assert.ok(matchesHealed("locator('[data-ui-element=\"testConfigBar\"]')", drift.healedSelector));
  assert.ok(matchesHealed(`locator("[data-ui-element='testConfigBar']")`, drift.healedSelector));
  assert.ok(!matchesHealed('getByTestId("testConfig-v2")', drift.healedSelector));
  assert.ok(!matchesHealed(undefined, drift.healedSelector));
});

test("casesFor: only failures whose error names the drift's old selector count as drift-caused", () => {
  const f = (message: string): Found => ({ title: "t", specFile: "a.spec.ts", status: "failed", message, retries: 0, rerunPassed: false });
  const found = [
    f("waiting for locator('[data-ui-element=\"testConfig\"]').getByRole('button')"),
    f("expect(page).toHaveURL(expected) failed"), // a pre-existing, unrelated failure
  ];
  assert.equal(casesFor(found, drift).length, 1);
});

test("verifiableFirst: cases whose test is green without drift come first, order otherwise kept", () => {
  const f = (title: string): Found => ({ title, specFile: "nav.spec.ts", status: "failed", message: "", retries: 0, rerunPassed: false });
  const ordered = verifiableFirst([f("nav bar"), f("deep link"), f("other")], new Set(["nav.spec.ts > nav bar"]));
  assert.deepEqual(ordered.map((x) => x.title), ["deep link", "other", "nav bar"]);
});

test("healIsRight: a drift needs the healed hook; a negative control (null) is right only when NOT healed", () => {
  assert.ok(healIsRight("healed", "locator('#aboutPage')", "#aboutPage"));
  assert.ok(!healIsRight("no-heal", undefined, "#aboutPage"));
  assert.ok(healIsRight("no-heal", undefined, null));
  assert.ok(healIsRight("not-drift", undefined, null));
  assert.ok(!healIsRight("healed", "locator('#somethingElse')", null));
});
