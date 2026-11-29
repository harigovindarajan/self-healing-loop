import { test } from "node:test";
import assert from "node:assert/strict";
import { confusionMatrix, gate1Failures } from "../src/confusion.js";


test("gate1Failures: passes a clean result, names each miss, requires locator-drift to be predicted", () => {
  const pass = confusionMatrix([
    { trueBucket: "locator-drift", predicted: "locator-drift" },
    { trueBucket: "data", predicted: "data" },
  ]);
  assert.deepEqual(gate1Failures(pass), []);

  const fail = confusionMatrix([
    { trueBucket: "locator-drift", predicted: "locator-drift" },
    { trueBucket: "real-regression", predicted: "locator-drift" },
    { trueBucket: "data", predicted: "environment" },
  ]);
  assert.deepEqual(gate1Failures(fail), [
    "locator-drift precision 0.50 < 0.90",
    "bucket locator-drift precision 0.50 < 0.70",
    "bucket environment precision 0.00 < 0.70",
  ]);

  const none = confusionMatrix([{ trueBucket: "data", predicted: "data" }]);
  assert.deepEqual(gate1Failures(none), ["locator-drift precision — < 0.90"]);
});
