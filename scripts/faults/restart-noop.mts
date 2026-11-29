import type { Page } from "@playwright/test";

/** real-regression: clicking the restart button no longer restarts the test. */
export default async function restartNoop(page: Page): Promise<void> {
  await page.addInitScript({
    content: `document.addEventListener("click", (e) => {
      const t = e.target instanceof Element && e.target.closest('[aria-label="Restart Test"]');
      if (t) { e.stopImmediatePropagation(); e.preventDefault(); }
    }, true);`,
  });
}
