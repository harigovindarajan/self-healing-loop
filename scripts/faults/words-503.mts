import type { Page } from "@playwright/test";

/** environment: the word list request fails (503), so no test can render words. */
export default async function words503(page: Page): Promise<void> {
  await page.route(/\/languages\/english\.json/, (route) => route.fulfill({ status: 503, body: "Service Unavailable" }));
}
