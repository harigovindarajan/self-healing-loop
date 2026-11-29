import type { Page } from "@playwright/test";

/** real-regression: the document title loses the product name. */
export default async function titleRegression(page: Page): Promise<void> {
  await page.addInitScript({
    content: `(() => {
      const fix = () => { if (document.title !== "Typing Test") document.title = "Typing Test"; };
      new MutationObserver(fix).observe(document, { subtree: true, childList: true, characterData: true });
      fix();
    })();`,
  });
}
