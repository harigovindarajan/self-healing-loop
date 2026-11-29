// Count how many elements each prefix of a locator chain matches on a live page.
//
//   node scripts/locator-probe.mjs <url> '<prefix 1>' '<prefix 2>' …   (cwd = the suite under test)
//   node scripts/locator-probe.mjs html:<file> '<prefix 1>' …            (a saved page, e.g. a trace snapshot)
//
// Prints a JSON array of counts, one per prefix. Each prefix is receiver-less Playwright source
// built by scripts/locator-chain.ts (e.g. `locator('#a').getByRole('button')`); only the whitelisted
// locator methods are accepted, so this replays locators and nothing else.
//
// Playwright resolves from the suite (cwd). SHL_PAGE_INIT, when set, names a module whose default
// export `(page) => Promise<void>` runs before navigation, so the probe sees the page the way the
// suite's fixtures do (e.g. injected drift). With `html:<file>` the page is that static HTML instead
// (no navigation, no app code, no page init): the failing page as a trace snapshot recorded it.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [url, ...chains] = process.argv.slice(2);
if (!url || chains.length === 0) {
  console.error("usage: node scripts/locator-probe.mjs <url> <prefix>…");
  process.exit(1);
}

const ALLOWED = new Set(["locator", "getByRole", "getByText", "getByLabel", "getByTestId", "getByPlaceholder", "getByAltText", "getByTitle", "first", "last", "nth", "filter", "and", "or"]);
for (const c of chains) {
  // Check the leading call and every `).method(` link; string/regex contents are not inspected.
  const first = /^([A-Za-z_]\w*)\(/.exec(c)?.[1];
  if (!first || !ALLOWED.has(first)) throw new Error(`refusing to probe non-locator expression: ${c}`);
  for (const m of c.matchAll(/\)\.([A-Za-z_]\w*)\(/g)) {
    if (!ALLOWED.has(m[1])) throw new Error(`refusing to probe non-locator method ${m[1]} in: ${c}`);
  }
}

const { chromium } = createRequire(join(process.cwd(), "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ locale: "en-US" });
  await page.addInitScript(() =>
    localStorage.setItem("acceptedCookies", JSON.stringify({ security: true, analytics: true, sentry: true })),
  );
  if (url.startsWith("html:")) {
    await page.setContent(readFileSync(url.slice(5), "utf8"), { waitUntil: "domcontentloaded" });
  } else {
    if (process.env.SHL_PAGE_INIT) {
      const init = (await import(pathToFileURL(resolve(process.env.SHL_PAGE_INIT)).href)).default;
      await init(page);
    }
    await page.goto(url, { waitUntil: "load" });
  }

  const build = (src) => new Function("page", `return page.${src};`)(page);
  // SPA: give the full chain up to 10s to render before counting, so "0" means absent, not "not yet".
  await build(chains.at(-1)).first().waitFor({ state: "attached", timeout: 10_000 }).catch(() => {});
  const counts = [];
  for (const c of chains) counts.push(await build(c).count());
  process.stdout.write(JSON.stringify(counts));
} finally {
  await browser.close();
}
