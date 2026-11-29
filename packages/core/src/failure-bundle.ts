// One well-formed record per failing test — the unit the Collector emits and the Classifier
// consumes. Carries the evidence heuristics need (error text, failed locator, console/network
// diagnostics, rerun outcome) without depending on Playwright types.
export interface NetworkFailure {
  url: string;
  method: string;
  status: number | null; // null = the request never got a response (e.g. requestfailed)
  failureText?: string;
}

export interface FailureBundle {
  failureId: string;
  testId: string; // `${specFile} > ${title}`
  specFile: string; // basename, e.g. "settings.spec.ts"
  title: string;
  status: "failed" | "timedOut" | "interrupted" | "passed";
  error: { message: string; stack?: string; snippet?: string };
  /** Selector/locator Playwright was waiting on, extracted from the error when present. */
  failedLocator?: string;
  /** Retry attempts beyond the first (Playwright `retries`). */
  retries: number;
  /** True if an isolated rerun passed — the canonical flake signal. */
  rerunPassed?: boolean;
  consoleErrors: string[];
  networkFailures: NetworkFailure[];
  artifacts: { trace?: string };
  createdAt: string;
}
