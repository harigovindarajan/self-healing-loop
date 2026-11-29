// Locator-chain attribution: which segment of a chained Playwright locator actually broke.
//
// A failure like
//   waiting for locator('[data-ui-element="testConfig"]').getByRole('button').filter({ hasText: /^words$/ })
// names the WHOLE chain, not the part that stopped matching. Drift is usually in one segment (here
// the root container's hook was renamed), so healing the last segment, or the first quoted string
// in the message, targets the wrong POM property. This module parses the chain into segments, and,
// given how many elements each prefix matches on the live page, names the first prefix that matches
// nothing: that segment is the break.
//
// Pure + offline: the live counts come from scripts/locator-probe.mjs, injected by the caller.

/** One `.method(args)` link of a locator chain, e.g. `locator('#x')` or `first()`. */
export interface Segment {
  method: string;
  /** Raw argument text between the parentheses, e.g. `'#x'` or `{ hasText: /^a$/ }`. */
  args: string;
  /** The segment as source, e.g. `locator('#x')`. */
  text: string;
}

/** Methods a probe may replay: locator builders and narrowing. Anything else is refused. */
export const CHAIN_METHODS = new Set([
  "locator",
  "getByRole",
  "getByText",
  "getByLabel",
  "getByTestId",
  "getByPlaceholder",
  "getByAltText",
  "getByTitle",
  "first",
  "last",
  "nth",
  "filter",
  "and",
  "or",
]);

const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Pull the full locator chain out of a Playwright error. Prefers the call log's `waiting for …` line
 * (actions), then the `Locator: …` line (web-first assertions). Returns undefined when the message
 * names no locator (e.g. a URL or value assertion).
 */
export function extractChain(message: string): string | undefined {
  const text = message.replace(ANSI, "");
  const line =
    /waiting for ((?:locator|getBy\w+)\(.*)$/m.exec(text)?.[1] ??
    /^\s*Locator: ((?:locator|getBy\w+)\(.*)$/m.exec(text)?.[1];
  if (!line) return undefined;
  // Keep only the leading chain: cut at the first top-level char after a closing segment that is
  // not another `.method(` (e.g. " to be visible").
  const segs = splitChain(line);
  return segs.length ? segs.map((s) => s.text).join(".") : undefined;
}

/**
 * Split `a(…).b(…).c(…)` into segments, respecting quotes, regex literals and nested brackets.
 * Stops at the first character that doesn't continue the chain. Unknown methods end the chain.
 */
export function splitChain(chain: string): Segment[] {
  const out: Segment[] = [];
  let i = 0;
  while (i < chain.length) {
    const m = /^\.?([A-Za-z_]\w*)\(/.exec(chain.slice(i));
    if (!m || !CHAIN_METHODS.has(m[1]!)) break;
    const method = m[1]!;
    const argsStart = i + m[0].length;
    const close = matchParen(chain, argsStart - 1);
    if (close < 0) break;
    const args = chain.slice(argsStart, close);
    out.push({ method, args, text: `${method}(${args})` });
    i = close + 1;
  }
  return out;
}

/** Index of the `)` closing the `(` at `open`, skipping strings, regexes and nested brackets; -1 if none. */
function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipQuoted(s, i, c);
      continue;
    }
    // A regex literal starts after `(`, `,`, `:` or `{` (ignoring spaces), e.g. { hasText: /^a$/ }.
    if (c === "/" && /[(,:{\[]\s*$/.test(s.slice(open, i))) {
      i = skipQuoted(s, i, "/");
      continue;
    }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") {
      depth--;
      if (depth === 0) return c === ")" ? i : -1;
    }
  }
  return -1;
}

function skipQuoted(s: string, start: number, q: string): number {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === q) return i;
  }
  return s.length;
}

/** Chain prefixes as source text: `[a(…), a(…).b(…), …]`, the strings a probe evaluates. */
export function prefixes(segments: readonly Segment[]): string[] {
  return segments.map((_, i) =>
    segments
      .slice(0, i + 1)
      .map((s) => s.text)
      .join("."),
  );
}

/** The selector a POM would contain for a segment: the bare string for `locator('…')`, else the call. */
export function segmentSelector(seg: Segment): string {
  if (seg.method === "locator") {
    const m = /^\s*(['"`])([\s\S]*)\1\s*$/.exec(seg.args);
    if (m) return m[2]!;
  }
  return seg.text;
}

export interface Attribution {
  /** Index of the first segment whose prefix matches nothing. */
  index: number;
  segment: Segment;
  /** What to search the POM for (see segmentSelector). */
  selector: string;
  /** Match counts per prefix, as probed. */
  counts: number[];
}

/**
 * Name the broken segment: the first prefix with zero matches. Narrowing segments (first/last/nth)
 * can't break on their own, so a zero there is attributed to the segment before it. Returns
 * undefined when every prefix matches, i.e. the element exists and the failure is not drift
 * (not visible, not stable, wrong text…).
 */
export function attributeBreak(segments: readonly Segment[], counts: readonly number[]): Attribution | undefined {
  let index = counts.findIndex((n) => n === 0);
  if (index < 0) return undefined;
  while (index > 0 && ["first", "last", "nth"].includes(segments[index]!.method)) index--;
  const segment = segments[index]!;
  return { index, segment, selector: segmentSelector(segment), counts: [...counts] };
}

/**
 * Where a call-form locator (`getByRole('button', { name: 'Restart Test' })`) sits in POM source, as
 * a `.call(...)` link of a chain; quote style, whitespace and trailing commas are ignored. -1 when
 * absent.
 */
export function findCall(text: string, call: string): number {
  if (!/^getBy\w+\(/.test(call)) return -1;
  const pattern = call
    .split("")
    .map((c) => {
      if (/['"`]/.test(c)) return "['\"`]\\s*";
      if (/\s/.test(c)) return "";
      // A formatter may add a trailing comma before a closing brace or paren.
      const lit = c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&") + "\\s*";
      return c === "}" || c === ")" ? `(?:,\\s*)?${lit}` : lit;
    })
    .join("");
  return new RegExp(`\\.\\s*${pattern}`).exec(text)?.index ?? -1;
}
