import type { Page } from "@playwright/test";

/** real-regression: the "numbers" modifier is on, but no word ever shows a digit. */
export default async function numbersBroken(page: Page): Promise<void> {
  await page.addInitScript({
    content: `(() => {
      const scrub = (root) => {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          if (/\\d/.test(n.nodeValue) && n.parentElement && n.parentElement.closest("#words")) n.nodeValue = n.nodeValue.replace(/\\d/g, "x");
        }
      };
      new MutationObserver((rs) => { for (const r of rs) for (const n of [r.target, ...r.addedNodes]) if (n.nodeType === 1 || n.nodeType === 3) scrub(n.nodeType === 3 ? n.parentNode || n : n); })
        .observe(document, { subtree: true, childList: true, characterData: true });
    })();`,
  });
}
