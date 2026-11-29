import type { FailureBundle } from "@shl/core";

// Minimal FailureBundle factory for tests. Defaults describe a locator-drift-ish failure with no
// strong heuristic signal (so the heuristic lands at 0.7 — below the 0.85 floor — and the LLM runs,
// unless a test overrides fields to drive a specific branch).
export function makeBundle(overrides: Partial<FailureBundle> = {}): FailureBundle {
  return {
    failureId: "f-test",
    testId: "settings.spec.ts > toggles persist",
    specFile: "settings.spec.ts",
    title: "toggles persist",
    status: "timedOut",
    error: { message: "Timeout 5000ms waiting for getByRole('button', { name: 'punctuation' })" },
    failedLocator: "getByRole('button', { name: 'punctuation' })",
    retries: 0,
    consoleErrors: [],
    networkFailures: [],
    artifacts: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}
