// Live-DOM hook snapshot: every element carrying a test hook, printed as the healer's DomElement[] JSON.
//
//   node scripts/dom-snapshot.mjs <url>        (run with cwd = the suite under test)
//
// The ARIA snapshot (aria-snapshot.mjs) can't see id / class / data-* hooks on containers with no role
// or name, which is exactly what a hook rename breaks; this gives @shl/healer's dom-similarity those
// hooks. Kept per element: id, class, name, every data-* and aria-label/role attribute. Playwright
// is the suite's own (resolved from the current directory), and SHL_PAGE_INIT runs before navigation
// so injected drift is visible (see scripts/locator-probe.mjs).
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const url = process.argv[2];
if (!url) {
  console.error("usage: node scripts/dom-snapshot.mjs <url>");
  process.exit(1);
}

const { chromium } = createRequire(join(process.cwd(), "package.json"))("playwright");

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ locale: "en-US" });
  // Same consent pre-seed the suite uses, so the cookie modal doesn't cover the page.
  await page.addInitScript(() =>
    localStorage.setItem("acceptedCookies", JSON.stringify({ security: true, analytics: true, sentry: true })),
  );
  if (process.env.SHL_PAGE_INIT) {
    const init = (await import(pathToFileURL(resolve(process.env.SHL_PAGE_INIT)).href)).default;
    await init(page);
  }
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});

  // A plain source string, not a function: see the addInitScript note in the suite's drift injector.
  const elements = await page.evaluate(`(() => {
    const keep = (n) => n === "id" || n === "class" || n === "name" || n === "role" || n === "aria-label" || n.startsWith("data-");
    const out = [];
    for (const el of document.querySelectorAll("*")) {
      const attrs = {};
      for (const a of el.attributes) if (keep(a.name) && a.value) attrs[a.name] = a.value;
      if (Object.keys(attrs).length) out.push({ tag: el.tagName.toLowerCase(), attrs });
    }
    return out;
  })()`);
  process.stdout.write(JSON.stringify(elements));
} finally {
  await browser.close();
}
