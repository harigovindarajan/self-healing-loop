// Pull the locator Playwright was waiting on out of an error message, following the project's
// locator hierarchy. Used as locator-drift evidence by the Classifier.
const PATTERNS = [
  /getBy\w+\([^)]*\)/, // getByRole(...), getByText(...), getByTestId(...)
  /locator\((['"`])(?:(?!\1).)*\1[^)]*\)/, // locator('...')
];

export function extractLocator(message: string): string | undefined {
  const waiting = message.match(/waiting for (.+)/);
  const haystack = waiting?.[1] ?? message;
  for (const re of PATTERNS) {
    const m = haystack.match(re);
    if (m) return m[0];
  }
  return undefined;
}

// Playwright error messages are ANSI-coloured; strip for stable storage/matching.
const ANSI = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}
