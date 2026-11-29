import { test } from "node:test";
import assert from "node:assert/strict";
import { serializeLabelled, labelledFilename, type LabelledBundle } from "../src/corpus.js";
import { makeBundle } from "./helpers/bundles.js";

test("serializeLabelled keeps the label OUT of the bundle (no answer-key leakage)", () => {
  const pair: LabelledBundle = { trueBucket: "locator-drift", bundle: makeBundle() };
  const parsed = JSON.parse(serializeLabelled(pair));

  assert.equal(parsed.trueBucket, "locator-drift");
  assert.ok(parsed.bundle.failureId, "bundle is preserved intact");
  // The classifier only ever reads parsed.bundle — it must carry no label of any kind.
  assert.equal("trueBucket" in parsed.bundle, false);
  assert.equal("bucket" in parsed.bundle, false);
  assert.equal("label" in parsed.bundle, false);
});

test("labelledFilename is deterministic and dedupes across volatile fields", () => {
  const a = labelledFilename({ trueBucket: "data", bundle: makeBundle({ failureId: "x" }) });
  const b = labelledFilename({
    trueBucket: "data",
    bundle: makeBundle({ failureId: "y", createdAt: "2030-01-01T00:00:00.000Z", retries: 3 }),
  });
  assert.equal(a, b); // same failure, different run metadata → same file → overwrite, no duplicates
  assert.match(a, /^data-[0-9a-f]{16}\.json$/);
});

test("different buckets or locators produce different filenames", () => {
  const base = makeBundle();
  assert.notEqual(
    labelledFilename({ trueBucket: "data", bundle: base }),
    labelledFilename({ trueBucket: "locator-drift", bundle: base }),
  );
  assert.notEqual(
    labelledFilename({ trueBucket: "data", bundle: base }),
    labelledFilename({ trueBucket: "data", bundle: makeBundle({ failedLocator: "getByRole('x')" }) }),
  );
});
