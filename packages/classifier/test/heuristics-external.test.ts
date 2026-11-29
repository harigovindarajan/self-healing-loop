// Stage-1 rules on failures from an EXTERNAL suite (no SHL recorder): the signal is in the message,
// or in the trace-derived diagnostics the host attaches. Messages are real monkeytype-e2e ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../src/heuristics.js";
import { makeBundle } from "./helpers/bundles.js";

test("a navigation error in the message is environment, with no recorder diagnostics", () => {
  const c = classify(
    makeBundle({
      error: { message: "Error: page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9/\nCall log:\n  - navigating to \"http://127.0.0.1:9/\", waiting until \"load\"\n" },
      failedLocator: undefined,
    }),
  );
  assert.equal(c.bucket, "environment");
  assert.deepEqual(c.evidence.hits, ["error: net::ERR_CONNECTION_REFUSED"]);
});

test("the app rejecting its data (an integrity check) is data, ahead of the locator timeout it causes", () => {
  const c = classify(
    makeBundle({
      error: { message: "TimeoutError: locator.waitFor: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator('#words').locator('.word').first() to be visible\n" },
      failedLocator: "#words",
      consoleErrors: ["Integrity check failed. Try refreshing the page. If this error persists, please contact support."],
    }),
  );
  assert.equal(c.bucket, "data");
});

test("a located element holding the wrong value is real-regression even though the message names a locator", () => {
  const c = classify(
    makeBundle({
      error: {
        message:
          "Error: expect(locator).toHaveAttribute(expected) failed\n\nLocator:  locator('#words').locator('.word.active')\nExpected: \"0\"\nReceived: \"2\"\nTimeout:  10000ms\n",
      },
      failedLocator: "#words",
    }),
  );
  assert.equal(c.bucket, "real-regression");
});

test("a locator assertion that found nothing stays locator-drift", () => {
  const c = classify(
    makeBundle({
      error: { message: "Error: expect(locator).toBeVisible() failed\n\nLocator: locator('#pageAbout')\nExpected: visible\nTimeout: 10000ms\nError: element(s) not found\n" },
      failedLocator: "#pageAbout",
    }),
  );
  assert.equal(c.bucket, "locator-drift");
});

test("a page-level value mismatch (toHaveTitle) is real-regression at the value-mismatch confidence", () => {
  const c = classify(
    makeBundle({
      error: { message: "Error: expect(page).toHaveTitle(expected) failed\n\nExpected pattern: /monkeytype/i\nReceived string:  \"Typing Test\"\nTimeout: 10000ms\n" },
      failedLocator: undefined,
    }),
  );
  assert.equal(c.bucket, "real-regression");
  assert.equal(c.confidence, 0.75);
});
