import type { Page, TestInfo } from "@playwright/test";

/** timing-flake: the word list answers 20s late on the first attempt; a retry gets it at once. */
export default async function slowWords(page: Page, testInfo: TestInfo): Promise<void> {
  if (testInfo.retry > 0) return;
  await page.route(/\/languages\/english\.json/, async (route) => {
    await new Promise((r) => setTimeout(r, 20_000));
    await route.continue().catch(() => {});
  });
}
