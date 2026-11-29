// Playwright custom reporter: writes one FailureBundle JSON per failing test into
// SHL_BUNDLE_DIR. Enabled by adding it to the `reporter` list (the sandbox does so when
// SHL_COLLECT is set). Reads the shl-console / shl-network attachments produced by the
// diagnostics recorder.
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  Reporter,
  TestCase,
  TestResult,
  FullResult,
} from "@playwright/test/reporter";
import type { FailureBundle, NetworkFailure } from "@shl/core";
import { extractLocator, stripAnsi } from "./extract.js";

const FAILED = new Set(["failed", "timedOut", "interrupted"]);

function slug(testId: string): string {
  return testId.replace(/[^a-z0-9]+/gi, "_").slice(0, 120);
}

function readJsonAttachment<T>(result: TestResult, name: string, fallback: T): T {
  const att = result.attachments.find((a) => a.name === name);
  if (!att) return fallback;
  try {
    const raw = att.body ? att.body.toString("utf8") : readFileSync(att.path!, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export default class ShlReporter implements Reporter {
  private dir = process.env.SHL_BUNDLE_DIR ?? "test-results/bundles";

  onBegin(): void {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (!FAILED.has(result.status)) return;

    const specFile = basename(test.location.file);
    const testId = `${specFile} > ${test.title}`;
    const message = stripAnsi(result.error?.message ?? "");
    // An isolated rerun that passes is the canonical flake signal — but a custom reporter only
    // observes it when retries are enabled (SHL_RETRIES) AND a retried attempt is visible as
    // passed. With the default retries:0 a flaky test either fails (no later pass to see) or
    // passes (not reported), so this stays undefined and the isolated-rerun probe UPSTREAM
    // (the collector demo / the loop's 3× rerun) owns flake detection — see collect-classify.ts.
    const sawRerunPass = result.retry > 0 && test.results.some((r) => r.status === "passed");

    const bundle: FailureBundle = {
      failureId: randomUUID(),
      testId,
      specFile,
      title: test.title,
      status: result.status as FailureBundle["status"],
      error: {
        message,
        stack: result.error?.stack ? stripAnsi(result.error.stack) : undefined,
        snippet: result.error?.snippet ? stripAnsi(result.error.snippet) : undefined,
      },
      failedLocator: extractLocator(message),
      retries: result.retry,
      // undefined unless an in-run retry was actually seen to pass; otherwise the rerun probe
      // is owned upstream (see comment above), which sets rerunPassed on the bundle directly.
      rerunPassed: sawRerunPass ? true : undefined,
      consoleErrors: readJsonAttachment<string[]>(result, "shl-console", []),
      networkFailures: readJsonAttachment<NetworkFailure[]>(result, "shl-network", []),
      artifacts: {
        trace: result.attachments.find((a) => a.name === "trace")?.path,
      },
      createdAt: new Date().toISOString(),
    };

    writeFileSync(join(this.dir, `${slug(testId)}.json`), JSON.stringify(bundle, null, 2));
  }

  onEnd(_result: FullResult): void {
    /* bundles already flushed per-test */
  }
}
