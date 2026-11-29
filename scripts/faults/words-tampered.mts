import type { Page } from "@playwright/test";

/** data: the word list arrives (200) but empty; the app rejects it ("Integrity check failed"). */
export default async function wordsTampered(page: Page): Promise<void> {
  await page.route(/\/languages\/english\.json/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ name: "english", words: [] }) }),
  );
}
