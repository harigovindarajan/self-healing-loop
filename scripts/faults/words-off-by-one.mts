import type { Page } from "@playwright/test";

/** real-regression: a 25-word test renders 24 words (the last one goes missing). */
export default async function wordsOffByOne(page: Page): Promise<void> {
  await page.addInitScript({
    content: `(() => {
      const trim = () => {
        const words = document.querySelectorAll("#words .word");
        if (words.length === 25) words[24].remove();
      };
      new MutationObserver(trim).observe(document, { subtree: true, childList: true });
    })();`,
  });
}
