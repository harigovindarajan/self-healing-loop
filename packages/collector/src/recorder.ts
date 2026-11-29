import type { Page, TestInfo } from "@playwright/test";
import type { NetworkFailure } from "@shl/core";

export interface Recording {
  consoleErrors: string[];
  networkFailures: NetworkFailure[];
}

// Only the app's own (same-origin) requests are a fault signal. Everything cross-origin —
// third-party SDKs (firebase/recaptcha/sentry), fonts, analytics — is baseline noise. An
// allowlist is robust where the old denylist had to be exhaustive: a stray third-party 4xx
// can no longer be mistaken for an app resource failure and misclassify a locator-drift as
// `environment`. (The env rule is checked before locator-drift in the Classifier.)
const APP_ORIGIN = (() => {
  try {
    return new URL(process.env.SANDBOX_BASE_URL ?? "http://127.0.0.1:3000").origin;
  } catch {
    return "http://127.0.0.1:3000";
  }
})();
const NOISE_CONSOLE =
  /Firebase failed to initialize|recaptcha|ERR_CERT_AUTHORITY_INVALID|net::ERR_CERT|identitytoolkit|gstatic/i;
// App source modules / bundler internals — their load (or abort on teardown) is not a
// resource-availability signal. We only care about data/asset fetches.
const APP_CODE_URL = /\.(?:tsx?|mjs|jsx?)(?:\?|$)|\/@vite\/|\/@fs\/|\/node_modules\//;
// Requests cancelled by navigation/teardown — not a real network failure.
const ABORTED = /ERR_ABORTED|aborted|cancell?ed/i;

function isAppOrigin(url: string): boolean {
  try {
    return new URL(url).origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

// A network failure is signal only when it's the app's own origin and not a bundler/module
// fetch (vite serves app .ts modules same-origin; a teardown abort there isn't a fault).
function isSignalFailure(url: string): boolean {
  return isAppOrigin(url) && !APP_CODE_URL.test(url);
}

// Wire page diagnostics the Collector later folds into a FailureBundle. Call in a fixture's
// setup (after `page` exists); the returned arrays fill as the test runs.
export function startRecording(page: Page): Recording {
  const consoleErrors: string[] = [];
  const networkFailures: NetworkFailure[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error" && !NOISE_CONSOLE.test(msg.text())) consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    if (!NOISE_CONSOLE.test(err.message)) consoleErrors.push(`pageerror: ${err.message}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400 && isSignalFailure(res.url())) {
      networkFailures.push({
        url: res.url(),
        method: res.request().method(),
        status: res.status(),
      });
    }
  });
  page.on("requestfailed", (req) => {
    const failureText = req.failure()?.errorText;
    if (!isSignalFailure(req.url()) || (failureText && ABORTED.test(failureText))) return;
    networkFailures.push({ url: req.url(), method: req.method(), status: null, failureText });
  });

  return { consoleErrors, networkFailures };
}

// Attach the recording so the reporter can read it from TestResult.attachments.
export async function attachRecording(testInfo: TestInfo, rec: Recording): Promise<void> {
  await testInfo.attach("shl-console", {
    body: Buffer.from(JSON.stringify(rec.consoleErrors)),
    contentType: "application/json",
  });
  await testInfo.attach("shl-network", {
    body: Buffer.from(JSON.stringify(rec.networkFailures)),
    contentType: "application/json",
  });
}
