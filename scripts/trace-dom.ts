// The page as the failing test saw it: rebuild the last DOM snapshot from a Playwright trace.
//
// Live helpers (dom-snapshot / locator-probe / aria-snapshot) reload the failing URL, which only
// shows the page's FIRST state. Many failures happen after interaction: the result panel exists
// only once a test is typed out, a dialog only after a click. Playwright's trace already holds a
// DOM snapshot per action, so the last main-frame snapshot is the failing page at the failing
// moment, drift and all, with no re-navigation and no SHL_PAGE_INIT.
//
// Snapshot format (Playwright's `frame-snapshot` trace events): `html` is a node tree where a node is
// a text string, `[tag, attrs, ...children]`, or a subtree reference `[[snapshotsAgo, nodeIndex]]`
// into an EARLIER snapshot of the same frame, whose nodes are numbered in post-order (text and
// element nodes only). Resolving references is what Playwright's own snapshot renderer does.
//
// Pure apart from reading the zip (`unzip`, already used by real-suite.ts's traceUrl).
import { execFileSync } from "node:child_process";
import type { NetworkFailure } from "@shl/core";
import type { DomElement } from "@shl/healer";

type RawNode = string | [string, Record<string, string>, ...RawNode[]] | [[number, number]];

interface FrameSnapshot {
  frameId: string;
  frameUrl: string;
  isMainFrame?: boolean;
  html: RawNode;
}

/** A resolved element: tag (lowercase), attributes, children. */
export interface TreeElement {
  tag: string;
  attrs: Record<string, string>;
  children: TreeNode[];
}
export type TreeNode = string | TreeElement;

export interface TraceDom {
  /** The snapshot's frame URL. */
  url: string;
  /** The resolved document tree. */
  root: TreeElement;
}

const isRef = (n: RawNode): n is [[number, number]] => Array.isArray(n) && Array.isArray(n[0]);

/** Post-order node list of one snapshot (text and element nodes; references aren't numbered). */
function postOrder(html: RawNode): RawNode[] {
  const out: RawNode[] = [];
  const visit = (n: RawNode): void => {
    if (typeof n === "string") out.push(n);
    else if (!isRef(n)) {
      for (const c of n.slice(2) as RawNode[]) visit(c);
      out.push(n);
    }
  };
  visit(html);
  return out;
}

/** Resolve snapshot `i` of one frame's snapshot list into a tree. */
export function resolveSnapshot(snaps: readonly RawNode[], i: number): TreeElement | undefined {
  const cache = new Map<number, RawNode[]>();
  const nodesOf = (k: number): RawNode[] => {
    let n = cache.get(k);
    if (!n) cache.set(k, (n = postOrder(snaps[k]!)));
    return n;
  };
  const resolve = (n: RawNode, k: number, depth: number): TreeNode | undefined => {
    if (depth > 2000) return undefined;
    if (typeof n === "string") return n;
    if (isRef(n)) {
      const [ago, index] = n[0];
      const target = k - ago;
      if (ago <= 0 || target < 0) return undefined;
      const node = nodesOf(target)[index];
      return node === undefined ? undefined : resolve(node, target, depth + 1);
    }
    const [tag, attrs, ...children] = n as [string, Record<string, string>, ...RawNode[]];
    const kept: Record<string, string> = {};
    for (const [name, value] of Object.entries(attrs ?? {})) if (!name.startsWith("__playwright")) kept[name] = value;
    return {
      tag: tag.toLowerCase(),
      attrs: kept,
      children: children.map((c) => resolve(c, k, depth + 1)).filter((c): c is TreeNode => c !== undefined),
    };
  };
  const html = snaps[i];
  if (html === undefined) return undefined;
  const root = resolve(html, i, 0);
  return typeof root === "object" ? root : undefined;
}

/** Every frame-snapshot event in trace text (one JSON event per line). */
export function frameSnapshots(traceText: string): FrameSnapshot[] {
  const out: FrameSnapshot[] = [];
  for (const line of traceText.split("\n")) {
    if (!line.includes('"frame-snapshot"')) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; snapshot?: FrameSnapshot };
      if (ev.type === "frame-snapshot" && ev.snapshot) out.push(ev.snapshot);
    } catch {
      // a truncated last line (trace cut at a crash) is skipped
    }
  }
  return out;
}

/**
 * The last main-frame snapshot on `origin` (when given), resolved. Snapshots reference earlier
 * snapshots of the SAME frame, so the list is grouped per frame before resolving.
 */
export function lastSnapshot(snapshots: readonly FrameSnapshot[], origin?: string): TraceDom | undefined {
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const s = snapshots[i]!;
    if (s.isMainFrame === false || (origin && !s.frameUrl.startsWith(origin))) continue;
    const same = snapshots.slice(0, i + 1).filter((x) => x.frameId === s.frameId);
    const root = resolveSnapshot(
      same.map((x) => x.html),
      same.length - 1,
    );
    if (root) return { url: s.frameUrl, root };
  }
  return undefined;
}

/** Read a trace zip and return its last main-frame DOM; undefined when it has none or can't be read. */
export function traceDom(zipPath: string, origin?: string): TraceDom | undefined {
  try {
    const names = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n");
    const snaps: FrameSnapshot[] = [];
    for (const name of names.filter((n) => /^\d+-trace\.trace$/.test(n)).sort()) {
      const text = execFileSync("unzip", ["-p", zipPath, name], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
      snaps.push(...frameSnapshots(text));
    }
    return lastSnapshot(snaps, origin);
  } catch {
    return undefined;
  }
}

/** Whitespace-collapsed text of an element's direct text children (not its descendants'). */
const ownText = (el: TreeElement): string =>
  el.children
    .filter((c): c is string => typeof c === "string")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

const SKIP = new Set(["script", "noscript", "style", "template", "iframe"]);

/** Flatten a tree into the healer's DomElement[] (document order; `parent` indexes this array). */
export function toDomElements(root: TreeElement): DomElement[] {
  const out: DomElement[] = [];
  const walk = (el: TreeElement, parent: number | undefined): void => {
    if (SKIP.has(el.tag)) return;
    const index = out.length;
    const text = ownText(el);
    out.push({ tag: el.tag, attrs: { ...el.attrs }, ...(text ? { text: text.slice(0, 200) } : {}), ...(parent !== undefined ? { parent } : {}) });
    for (const c of el.children) if (typeof c === "object") walk(c, index);
  };
  walk(root, undefined);
  return out;
}

const escText = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string): string => escText(s).replace(/"/g, "&quot;");
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/**
 * Static HTML for the snapshot, scripts removed, so a probe can `page.setContent()` it and count
 * locators against the failing page without booting the app.
 */
export function toHtml(root: TreeElement): string {
  const ser = (n: TreeNode): string => {
    if (typeof n === "string") return escText(n);
    if (SKIP.has(n.tag)) return "";
    const attrs = Object.entries(n.attrs)
      .map(([k, v]) => ` ${k}="${escAttr(v)}"`)
      .join("");
    if (VOID.has(n.tag)) return `<${n.tag}${attrs}>`;
    return `<${n.tag}${attrs}>${n.children.map(ser).join("")}</${n.tag}>`;
  };
  return `<!doctype html>${ser(root)}`;
}

// ── diagnostics: what an SHL recorder fixture would have captured, read from the trace ───────────

export interface TraceDiagnostics {
  /** Uncaught page errors (the app's own crashes), oldest first. */
  consoleErrors: string[];
  /** Failed requests to the app's origin: a >=400 response, or no response at all. */
  networkFailures: NetworkFailure[];
}

/**
 * The failure's diagnostics from its trace, scoped the way the classifier's rules expect: only the
 * app's own origin and only real crashes. A live third-party page is noisy (ad networks failing by
 * the dozen, the app logging a rate-limited GitHub call on every load), and console.error is a log
 * channel, so only UNCAUGHT page errors count as console errors (minus those about another host's
 * resource, see aboutOtherHost), and only requests to `origin`
 * (scheme + host + port, not sibling subdomains such as an API host) count as network failures.
 * Aborted requests (net::ERR_ABORTED: navigation away, a cancelled beacon) are not failures.
 */
export function traceDiagnostics(zipPath: string, origin: string): TraceDiagnostics {
  const out: TraceDiagnostics = { consoleErrors: [], networkFailures: [] };
  let names: string[];
  try {
    names = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n");
  } catch {
    return out;
  }
  const read = (name: string): string => {
    try {
      return execFileSync("unzip", ["-p", zipPath, name], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
    } catch {
      return "";
    }
  };
  for (const name of names.filter((n) => /^\d+-trace\.trace$/.test(n)).sort()) {
    for (const line of read(name).split("\n")) {
      if (!line.includes('"pageError"')) continue;
      try {
        const ev = JSON.parse(line) as { method?: string; params?: { error?: { error?: { message?: string }; value?: string } } };
        const msg = ev.params?.error?.error?.message ?? ev.params?.error?.value;
        if (ev.method === "pageError" && msg && !aboutOtherHost(msg, origin)) out.consoleErrors.push(msg.slice(0, 500));
      } catch {
        // skip a malformed line
      }
    }
  }
  for (const name of names.filter((n) => /^\d+-trace\.network$/.test(n)).sort()) {
    for (const line of read(name).split("\n")) {
      if (!line.includes('"resource-snapshot"')) continue;
      try {
        const s = (JSON.parse(line) as { snapshot?: NetworkSnapshot }).snapshot;
        const url = s?.request?.url;
        if (!s || !url || !sameOrigin(url, origin)) continue;
        const status = s.response?.status ?? -1;
        const failureText = s.response?._failureText;
        if (failureText?.includes("ERR_ABORTED")) continue;
        if (status >= 400 || status < 0 || failureText) {
          out.networkFailures.push({
            url,
            method: s.request?.method ?? "GET",
            status: status < 0 ? null : status,
            ...(failureText ? { failureText } : {}),
          });
        }
      } catch {
        // skip a malformed line
      }
    }
  }
  return out;
}

interface NetworkSnapshot {
  request?: { url?: string; method?: string };
  response?: { status?: number; _failureText?: string };
}

/**
 * True when an error names only hosts other than the app's ("Failed to fetch (api.example.com)",
 * "… https://cdn.other/x.js"): a failure of another origin, outside the scope the network failures
 * use too. An error that names no host (an app crash) is kept.
 */
export function aboutOtherHost(message: string, origin: string): boolean {
  const app = new URL(origin).host;
  const hosts = [
    ...[...message.matchAll(/\bhttps?:\/\/([^/\s)'"]+)/g)].map((m) => m[1]!),
    ...[...message.matchAll(/\(((?:[a-z0-9-]+\.)+[a-z]{2,})\)/gi)].map((m) => m[1]!),
  ];
  return hosts.length > 0 && hosts.every((h) => h.toLowerCase() !== app.toLowerCase());
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}
