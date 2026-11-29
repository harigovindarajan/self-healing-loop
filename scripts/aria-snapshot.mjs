// ARIA snapshot of a live page, printed as the healer's `{ url, nodes }` AriaSnapshot JSON.
//
//   node scripts/aria-snapshot.mjs <url>        (run with cwd = the suite under test)
//
// Playwright is resolved from the CURRENT DIRECTORY (the external suite), not from this repo, so the
// snapshot uses the same Playwright + browser build the suite runs with. The tree comes from
// Chromium's own accessibility tree over CDP: role + accessible name exactly as getByRole sees them.
// Ignored/generic wrapper nodes are collapsed so their children hoist up to the nearest kept ancestor.
// SHL_PAGE_INIT, when set, names a module whose default export `(page) => Promise<void>` runs before
// navigation (see scripts/locator-probe.mjs), so the snapshot sees what the suite's fixtures see.
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const url = process.argv[2];
if (!url) {
  console.error("usage: node scripts/aria-snapshot.mjs <url>");
  process.exit(1);
}

const { chromium } = createRequire(join(process.cwd(), "package.json"))("playwright");
const SKIP_ROLES = new Set(["none", "generic", "presentation", "InlineTextBox", "StaticText", "LineBreak"]);

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ locale: "en-US" });
  // Same consent pre-seed the suite uses, so the cookie modal doesn't own the tree.
  await page.addInitScript(() =>
    localStorage.setItem("acceptedCookies", JSON.stringify({ security: true, analytics: true, sentry: true })),
  );
  if (process.env.SHL_PAGE_INIT) {
    const init = (await import(pathToFileURL(resolve(process.env.SHL_PAGE_INIT)).href)).default;
    await init(page);
  }
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});

  const cdp = await page.context().newCDPSession(page);
  const { nodes: ax } = await cdp.send("Accessibility.getFullAXTree");
  const byId = new Map(ax.map((n) => [n.nodeId, n]));

  /** Convert one AX node to AriaNode[] (empty when skipped, children hoisted). */
  const convert = (n) => {
    const children = (n.childIds ?? []).flatMap((id) => (byId.has(id) ? convert(byId.get(id)) : []));
    const role = n.role?.value;
    const name = n.name?.value?.trim();
    if (n.ignored || !role || SKIP_ROLES.has(role)) return children;
    const disabled = n.properties?.some((p) => p.name === "disabled" && p.value?.value === true);
    return [{ role, ...(name ? { name } : {}), ...(disabled ? { disabled: true } : {}), children }];
  };

  const root = ax.find((n) => !n.parentId);
  process.stdout.write(JSON.stringify({ url: page.url(), nodes: root ? convert(root) : [] }));
} finally {
  await browser.close();
}
