import { test } from "node:test";
import assert from "node:assert/strict";
import { failureSignature } from "../src/signature.js";
import { makeBundle } from "./helpers/bundles.js";

test("signature is stable across volatile fields (id, time, retries, numbers, whitespace)", () => {
  const a = failureSignature(
    makeBundle({
      failureId: "f-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      retries: 0,
      error: { message: "Timeout 5000ms waiting for getByRole('button', { name: 'punctuation' })" },
    }),
  );
  const b = failureSignature(
    makeBundle({
      failureId: "f-99",
      createdAt: "2026-05-30T12:34:56.000Z",
      retries: 2,
      error: { message: "Timeout   9000ms   waiting for getByRole('button', { name: 'punctuation' })" },
    }),
  );
  assert.equal(a, b);
});

test("signature has the sig_ prefix and fixed width", () => {
  const s = failureSignature(makeBundle());
  assert.match(s, /^sig_[0-9a-f]{16}$/);
});

test("different failed locators produce different signatures", () => {
  const a = failureSignature(makeBundle({ failedLocator: "getByRole('button', { name: 'a' })" }));
  const b = failureSignature(makeBundle({ failedLocator: "getByRole('button', { name: 'b' })" }));
  assert.notEqual(a, b);
});

test("different specs produce different signatures", () => {
  const a = failureSignature(makeBundle({ specFile: "settings.spec.ts" }));
  const b = failureSignature(makeBundle({ specFile: "typing.spec.ts" }));
  assert.notEqual(a, b);
});

test("network failures with the same query but different params collapse together", () => {
  const a = failureSignature(makeBundle({ networkFailures: [{ url: "https://x/api?ts=1", method: "GET", status: 500 }] }));
  const b = failureSignature(makeBundle({ networkFailures: [{ url: "https://x/api?ts=2", method: "GET", status: 500 }] }));
  assert.equal(a, b);
});
