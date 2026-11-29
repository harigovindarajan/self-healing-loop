// DOM-similarity candidates: heal an attribute-hook rename from the live DOM alone.
//
// The ARIA ranking (strategies.ts) can only propose role/label/text locators, so it has nothing to
// offer when the drifted locator is a CSS hook on a container with no role or name — the common
// `[data-ui-element="testConfig"]` / `#pageAbout` shape a frontend refactor renames. Those renames
// keep the attribute and change its value, usually to a close relative of the old one
// (testConfig → testConfigBar, pageAbout → aboutPage). So: parse the broken selector into
// (attribute, value), look at every live element carrying that attribute, and rank the values by
// token similarity to the old one. The result is evidence, not a guess — every candidate exists on
// the page — and the heal loop's 3× rerun is still what decides whether it is right.
//
// Some renames share no tokens (about → info). For those the POM itself is the evidence: the suite
// names every hook value it expects, so when the old value is one of them and exactly ONE live value
// of the same attribute is named nowhere in the POM, that value is the rename's only explanation
// (a "sole unexplained" candidate, scored just above the similarity floor). Two or more unexplained
// values are ambiguous and propose nothing.
//
// Pure over its inputs; the DOM snapshot is injected (HealDeps.dom), so tests pass a fixture.

/** One element of a live-DOM snapshot: its tag and the attributes a hook selector can name. */
export interface DomElement {
  tag: string;
  /** Attribute name → value. `id` and `class` included; `class` is the raw space-separated list. */
  attrs: Record<string, string>;
  /** The element's own text (its direct text children, whitespace-collapsed), when it has any. */
  text?: string;
  /** Index of the parent element in the same snapshot array (absent for the root). */
  parent?: number;
}

/** Injected live-DOM accessor. Must never throw into the loop — failures degrade to no candidates. */
export interface DomSnapshotDeps {
  elements(): Promise<DomElement[]>;
}

/** A simple hook selector: `#id`, `.class` or `[attr="value"]`, optionally tag-qualified. */
export interface HookSelector {
  tag?: string;
  attr: string;
  value: string;
  form: "id" | "class" | "attr";
}

export interface DomCandidate {
  /** Receiver-less Playwright call, e.g. `locator('[data-ui-element="testConfigBar"]')`. */
  expression: string;
  /** The bare CSS selector inside it. */
  selector: string;
  /** The hook's new value (what a parameterised selector's placeholder now has to produce). */
  value: string;
  /**
   * Why it was proposed: a similar hook value, the only live value the POM doesn't name, similar
   * copy (a `getByText` drift), or a container re-found by its visible label (label-anchored).
   */
  reason: "similar" | "sole-unexplained" | "similar-text" | "label-anchored";
  /** label-anchored only: the label text the selector keys on (a template's placeholder value). */
  anchor?: string;
  /** Similarity of the new value to the old one, in [0, 1]. */
  score: number;
  /** How many live elements the selector matches (1 is what a POM hook should be). */
  matches: number;
}

/** Below this, a value is too unlike the old one to call it the same hook renamed. */
export const MIN_DOM_SIMILARITY = 0.5;

/** Score of a sole-unexplained candidate: above the floor, below any strong name match. */
export const SOLE_UNEXPLAINED_SCORE = 0.6;

/** Every word-like value inside the string/template literals of a source text (the POM's named hooks). */
export function literalValues(source: string): Set<string> {
  const out = new Set<string>();
  // Comments first: an apostrophe in prose ("monkeytype's") would otherwise pair with a real quote.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  for (const m of code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) {
    for (const v of m[2]!.split(/[^\w-]+/)) if (v) out.add(v);
  }
  return out;
}

const HOOK_RE =
  /^([a-zA-Z][\w-]*)?(?:#([\w-]+)|\.([\w-]+)|\[\s*([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*\])$/;

/** Parse a broken selector into a hook; undefined for anything more complex (combinators, lists…). */
export function parseHookSelector(selector: string): HookSelector | undefined {
  const m = HOOK_RE.exec(selector.trim());
  if (!m) return undefined;
  const tag = m[1];
  if (m[2] !== undefined) return { tag, attr: "id", value: m[2], form: "id" };
  if (m[3] !== undefined) return { tag, attr: "class", value: m[3], form: "class" };
  return { tag, attr: m[4]!, value: m[5] ?? m[6] ?? "", form: "attr" };
}

/** camelCase / kebab / snake / digit boundaries → lowercase tokens. */
export function tokens(s: string): string[] {
  return s
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^a-zA-Z\d]+|(?<=\D)(?=\d)|(?<=\d)(?=\D)/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

/** A token with a plural `s` dropped, so `leaderboards` and `leaderboard` compare equal. */
const stem = (t: string): string => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t);

/** Token-set Jaccard (plural-insensitive), plus a containment bonus (testConfig ⊂ testConfigBar). In [0, 1]. */
export function valueSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const ta = new Set(tokens(a).map(stem));
  const tb = new Set(tokens(b).map(stem));
  if (ta.size === 0 || tb.size === 0) return 0;
  const inter = [...ta].filter((t) => tb.has(t)).length;
  const jaccard = inter / new Set([...ta, ...tb]).size;
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  const contains = la.includes(lb) || lb.includes(la) ? 0.2 : 0;
  return Math.min(1, 0.8 * jaccard + contains);
}

function selectorFor(h: HookSelector, value: string): string {
  const tag = h.tag ?? "";
  if (h.form === "id") return `${tag}#${value}`;
  if (h.form === "class") return `${tag}.${value}`;
  return `${tag}[${h.attr}="${value}"]`;
}

function valuesOf(el: DomElement, h: HookSelector): string[] {
  const raw = el.attrs[h.attr];
  if (raw === undefined) return [];
  return h.form === "class" ? raw.split(/\s+/).filter(Boolean) : [raw];
}

/**
 * Rank live hook values that could be `broken` renamed. Empty when the selector isn't a simple hook,
 * when the old value is still on the page (then it isn't a rename), or when nothing is similar enough.
 * Unique matches outrank repeated ones at equal similarity; ties keep document order.
 */
export function domCandidates(
  broken: string,
  elements: DomElement[],
  opts: {
    minScore?: number;
    limit?: number;
    /** Hook values the suite already names (see literalValues); enables sole-unexplained. */
    knownValues?: ReadonlySet<string>;
  } = {},
): DomCandidate[] {
  const h = parseHookSelector(broken);
  if (!h) return [];
  const minScore = opts.minScore ?? MIN_DOM_SIMILARITY;

  const counts = new Map<string, number>();
  for (const el of elements) {
    if (h.tag && el.tag.toLowerCase() !== h.tag.toLowerCase()) continue;
    for (const v of new Set(valuesOf(el, h))) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  if (counts.has(h.value)) return [];

  const out: DomCandidate[] = [];
  const add = (value: string, score: number, reason: DomCandidate["reason"]): void => {
    const selector = selectorFor(h, value);
    const matches = counts.get(value)!;
    out.push({ expression: `locator('${selector.replace(/'/g, "\\'")}')`, selector, value, reason, score, matches });
  };
  for (const value of counts.keys()) {
    const score = valueSimilarity(h.value, value);
    if (score >= minScore) add(value, score, "similar");
  }
  const known = opts.knownValues;
  if (known?.has(h.value)) {
    const unexplained = [...counts.keys()].filter((v) => !known.has(v));
    const [only] = unexplained;
    if (unexplained.length === 1 && only !== undefined && !out.some((c) => c.value === only)) {
      add(only, SOLE_UNEXPLAINED_SCORE, "sole-unexplained");
    }
  }
  return out
    .map((c, i) => ({ c, i }))
    .sort((a, b) => b.c.score - a.c.score || Number(b.c.matches === 1) - Number(a.c.matches === 1) || a.i - b.i)
    .map(({ c }) => c)
    .slice(0, opts.limit ?? 5);
}

// ── text drift: `getByText('…')` whose copy changed ─────────────────────────────────────────────

/** A `getByText('…')` / `getByText("…", { exact: true })` call; undefined for anything else. */
export function parseTextLocator(locator: string): { text: string; exact: boolean } | undefined {
  const m = /^getByText\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*(?:,\s*\{([^}]*)\}\s*)?\)$/.exec(locator.trim());
  if (!m) return undefined;
  return { text: m[2]!.replace(/\\(.)/g, "$1"), exact: /exact\s*:\s*true/.test(m[3] ?? "") };
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Longest copy a text candidate may have: labels and headings, not paragraphs. */
const MAX_TEXT_LENGTH = 80;

/**
 * Copy-change candidates for a broken `getByText`: live element texts ranked by word similarity to
 * the old copy (`bug report or feature request` → `bug report / feature request`). Empty when the old
 * copy is still on the page (then it isn't a copy change) or nothing is similar enough. A candidate
 * is made exact when the plain form would match several elements and the exact one only one.
 */
export function textCandidates(
  broken: string,
  elements: DomElement[],
  opts: { minScore?: number; limit?: number } = {},
): DomCandidate[] {
  const t = parseTextLocator(broken);
  if (!t) return [];
  const minScore = opts.minScore ?? MIN_DOM_SIMILARITY;
  const texts = elements.map((e) => (e.text ? norm(e.text) : "")).filter(Boolean);
  const old = norm(t.text);
  const hit = (x: string, exact: boolean): boolean => (exact ? x === old : x.toLowerCase().includes(old.toLowerCase()));
  if (texts.some((x) => hit(x, t.exact))) return [];

  const count = (value: string, exact: boolean): number =>
    texts.filter((x) => (exact ? x === value : x.toLowerCase().includes(value.toLowerCase()))).length;
  const seen = new Set<string>();
  const out: DomCandidate[] = [];
  for (const value of texts) {
    if (value.length > MAX_TEXT_LENGTH || seen.has(value)) continue;
    seen.add(value);
    const score = valueSimilarity(old, value);
    if (score < minScore) continue;
    let exact = t.exact;
    let matches = count(value, exact);
    if (!exact && matches > 1 && count(value, true) === 1) {
      exact = true;
      matches = 1;
    }
    const lit = `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    const expression = exact ? `getByText(${lit}, { exact: true })` : `getByText(${lit})`;
    out.push({ expression, selector: expression, value, reason: "similar-text", score, matches });
  }
  return out
    .map((c, i) => ({ c, i }))
    .sort((a, b) => b.c.score - a.c.score || Number(b.c.matches === 1) - Number(a.c.matches === 1) || a.i - b.i)
    .map(({ c }) => c)
    .slice(0, opts.limit ?? 5);
}

// ── structural drift: a container re-found by its visible label ──────────────────────────────────
//
// Some refactors drop the hook that named a container and keep only a generic one shared by its
// siblings: `.group.wpm .bottom` (a stat group named by class, then its value) became a list of
// `[data-ui-element="resultStat"]` containers told apart only by their label text ("wpm"), each with
// a `[data-ui-element="resultStatValue"]`. The old hook's value usually survives as that label. So,
// given the drifted value (`wpm`), find the element whose own text is exactly it, climb to the
// nearest ancestor carrying a data-* hook that several elements share (the repeated container), and,
// when the old selector reached into the container, take the container's own hooked part that does
// not hold the label. The result keys on the label with Playwright's `:has(:text-is(…))`:
//   [data-ui-element="resultStat"]:has(:text-is("wpm")) [data-ui-element="resultStatValue"]

/** Attributes that describe state or styling rather than naming an element. */
const NON_HOOK = /^data-(?:ui-state|ui-variant|status|balloon|state|theme|testid-ignore)|^data-.*(?:pos|break)$/;

/** data-* hooks of an element (attribute → value), state/styling attributes excluded. */
function hooksOf(el: DomElement): [string, string][] {
  return Object.entries(el.attrs).filter(([k, v]) => k.startsWith("data-") && !NON_HOOK.test(k) && v !== "");
}

/** The hook values a compound selector names (`.group.wpm .bottom` → group, wpm, bottom). */
export function selectorValues(selector: string): string[] {
  const out: string[] = [];
  for (const m of selector.matchAll(/[.#]([\w-]+)|=\s*["']([^"']+)["']/g)) out.push(m[1] ?? m[2]!);
  return out;
}

/** True when the selector reaches into a descendant (a top-level space or `>` combinator). */
function hasDescendant(selector: string): boolean {
  let depth = 0;
  let quote = "";
  const s = selector.trim();
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (depth === 0 && (c === " " || c === ">")) return true;
  }
  return false;
}

/** Score of a label-anchored candidate: structural evidence, below a strong hook-name match. */
export const LABEL_ANCHORED_SCORE = 0.55;

/** How far above the label the repeated container may sit. */
const MAX_CLIMB = 6;

export function anchoredCandidates(
  broken: string,
  elements: DomElement[],
  opts: { anchor?: string; limit?: number } = {},
): DomCandidate[] {
  if (!elements.some((e) => e.parent !== undefined)) return []; // needs the tree (parent links)
  const anchors = opts.anchor ? [opts.anchor] : selectorValues(broken);
  const wantsChild = hasDescendant(broken);
  const hookCount = new Map<string, number>();
  for (const el of elements) for (const [k, v] of hooksOf(el)) hookCount.set(`${k}=${v}`, (hookCount.get(`${k}=${v}`) ?? 0) + 1);
  const shared = ([k, v]: [string, string]): boolean => (hookCount.get(`${k}=${v}`) ?? 0) >= 2;
  const ancestors = (i: number): number[] => {
    const out: number[] = [];
    for (let p = elements[i]!.parent; p !== undefined && out.length < 64; p = elements[p]!.parent) out.push(p);
    return out;
  };
  const textIs = (i: number, a: string): boolean => norm(elements[i]!.text ?? "").toLowerCase() === a.toLowerCase();

  const out: DomCandidate[] = [];
  for (const anchor of anchors) {
    const labels = elements.map((_, i) => i).filter((i) => textIs(i, anchor));
    if (labels.length !== 1) continue; // absent, or ambiguous: no single container to re-find
    const label = labels[0]!;
    const up = ancestors(label);
    for (const c of up.slice(0, MAX_CLIMB)) {
      const hook = hooksOf(elements[c]!).find(shared);
      if (!hook) continue;
      const [attr, value] = hook;
      let selector = `[${attr}="${value}"]:has(:text-is("${anchor.replace(/"/g, '\\"')}"))`;
      if (wantsChild) {
        const labelPath = new Set([label, ...up]);
        const part = elements.findIndex(
          (e, i) => !labelPath.has(i) && ancestors(i).includes(c) && hooksOf(e).some(shared),
        );
        if (part < 0) break;
        const [attr2, value2] = hooksOf(elements[part]!).find(shared)!;
        selector += ` [${attr2}="${value2}"]`;
      }
      out.push({
        expression: `locator('${selector.replace(/'/g, "\\'")}')`,
        selector,
        value: anchor,
        reason: "label-anchored",
        anchor,
        score: LABEL_ANCHORED_SCORE,
        matches: 1,
      });
      break;
    }
  }
  return out.slice(0, opts.limit ?? 5);
}
