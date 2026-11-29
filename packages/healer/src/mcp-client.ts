// Thin wrapper around the Playwright-MCP ARIA-snapshot tools (`browser_snapshot` et al.).
//
// Why a wrapper and not Playwright's built-in retry-until-green healer: the project's whole premise
// is an *auditable* heal, not an opaque self-correcting locator. So we drive the accessibility tree
// ourselves — fetch a snapshot, hand the candidate nodes to the KB-ranked strategy step — and keep
// full provenance. Playwright's own "fix the locator until the click works" path is deliberately NOT
// used.
//
// Testability: every call goes through an injected `McpTransport` (the minimal slice of an MCP
// client we need: `callTool`). Production wires `@playwright/mcp`'s connection; unit tests pass a
// fake that returns a canned ARIA snapshot, so nothing here touches a real browser or a socket.

/** Roles we treat as interactive — the ones a heal would ever target. Everything else is context. */
export type AriaRole = string;

/** One node of a flattened ARIA snapshot. `ref` is the MCP node handle (e.g. "e12"). */
export interface AriaNode {
  role: AriaRole;
  /** Accessible name, when the node exposes one. */
  name?: string;
  /** MCP element reference, used to act on / re-query the node. */
  ref?: string;
  /** data-testid, when the page exposes one on this node. */
  testId?: string;
  /** Whether the node is disabled/aria-disabled. */
  disabled?: boolean;
  /** Children in document order. Empty array when none. */
  children: AriaNode[];
}

/** A snapshot of the accessibility tree at a point in time, plus the URL it was taken on. */
export interface AriaSnapshot {
  url?: string;
  /** The roots of the accessibility tree (usually a single document/root node). */
  nodes: AriaNode[];
  /** The raw tool payload, kept verbatim for the audit trail. */
  raw?: unknown;
}

/** A single MCP tool call's result, mirroring the MCP `CallToolResult` content shape we consume. */
export interface McpToolResult {
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  /** Some tools (snapshot) attach structured data here. */
  structuredContent?: unknown;
  isError?: boolean;
}

/**
 * The minimal MCP-client slice the healer needs. An `@modelcontextprotocol/sdk` `Client` already
 * satisfies this (`client.callTool({ name, arguments })`), and so does a one-method fake — which is
 * exactly what keeps the unit tests offline.
 */
export interface McpTransport {
  callTool(args: { name: string; arguments?: Record<string, unknown> }): Promise<McpToolResult>;
}

export interface McpClientOptions {
  /** Tool name for the ARIA snapshot. Defaults to Playwright-MCP's `browser_snapshot`. */
  snapshotTool?: string;
}

const DEFAULT_SNAPSHOT_TOOL = "browser_snapshot";

/**
 * Wraps an injected {@link McpTransport}. Exposes `snapshot()` to fetch the current ARIA tree and
 * `candidatesFor()` to flatten it to the interactive nodes a heal would consider.
 */
export class McpClient {
  private readonly transport: McpTransport;
  private readonly snapshotTool: string;

  constructor(transport: McpTransport, options: McpClientOptions = {}) {
    this.transport = transport;
    this.snapshotTool = options.snapshotTool ?? DEFAULT_SNAPSHOT_TOOL;
  }

  /** Fetch and parse an ARIA snapshot via the snapshot tool. */
  async snapshot(args: Record<string, unknown> = {}): Promise<AriaSnapshot> {
    const res = await this.transport.callTool({ name: this.snapshotTool, arguments: args });
    if (res.isError) {
      const text = firstText(res);
      throw new Error(`MCP ${this.snapshotTool} failed${text ? `: ${text}` : ""}`);
    }
    return parseSnapshot(res);
  }

  /**
   * The flattened, interactive candidate nodes for a target. When `targetRole`/`targetName` are
   * given they pre-filter to matches (case-insensitive name contains), otherwise every named
   * interactive node is returned in document order. Ranking is NOT done here — that is the KB-aware
   * `strategies` step's job; this only narrows the search space.
   */
  async candidatesFor(
    target: { role?: AriaRole; name?: string } = {},
    args: Record<string, unknown> = {},
  ): Promise<AriaNode[]> {
    const snap = await this.snapshot(args);
    const flat = flatten(snap.nodes);
    const named = flat.filter((n) => n.name != null && n.name !== "");
    if (target.role == null && (target.name == null || target.name === "")) return named;
    const wantName = target.name?.toLowerCase();
    return named.filter((n) => {
      if (target.role != null && n.role !== target.role) return false;
      if (wantName != null && !(n.name ?? "").toLowerCase().includes(wantName)) return false;
      return true;
    });
  }
}

/** Depth-first flatten of an ARIA tree into document order. */
export function flatten(nodes: AriaNode[]): AriaNode[] {
  const out: AriaNode[] = [];
  const walk = (n: AriaNode): void => {
    out.push(n);
    for (const c of n.children) walk(c);
  };
  for (const n of nodes) walk(n);
  return out;
}

function firstText(res: McpToolResult): string | undefined {
  const c = res.content?.find((p) => p.type === "text" && typeof p.text === "string");
  return c?.text;
}

/**
 * Parse a tool result into an {@link AriaSnapshot}. Two shapes are accepted, in priority order:
 *   1. `structuredContent` already an `{ url?, nodes }` object (a well-behaved server / our fake).
 *   2. A JSON string in the first text content block with the same shape.
 * Anything else yields an empty-node snapshot rather than throwing — a missing snapshot is a
 * recoverable "no candidates" outcome for the ranking step, not a crash.
 */
export function parseSnapshot(res: McpToolResult): AriaSnapshot {
  const structured = res.structuredContent;
  if (isSnapshotShape(structured)) {
    return { url: structured.url, nodes: normalizeNodes(structured.nodes), raw: structured };
  }
  const text = firstText(res);
  if (text != null) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isSnapshotShape(parsed)) {
        return { url: parsed.url, nodes: normalizeNodes(parsed.nodes), raw: parsed };
      }
    } catch {
      // Not JSON (e.g. the YAML-ish snapshot dump) — fall through to the empty snapshot.
    }
  }
  return { nodes: [], raw: res.structuredContent ?? text };
}

interface RawSnapshotShape {
  url?: string;
  nodes: unknown[];
}

function isSnapshotShape(v: unknown): v is RawSnapshotShape {
  return typeof v === "object" && v !== null && Array.isArray((v as { nodes?: unknown }).nodes);
}

/** Coerce loosely-typed raw nodes into {@link AriaNode}, defaulting children to []. */
function normalizeNodes(raw: unknown[]): AriaNode[] {
  const out: AriaNode[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    out.push({
      role: typeof r.role === "string" ? r.role : "",
      name: typeof r.name === "string" ? r.name : undefined,
      ref: typeof r.ref === "string" ? r.ref : undefined,
      testId: typeof r.testId === "string" ? r.testId : undefined,
      disabled: typeof r.disabled === "boolean" ? r.disabled : undefined,
      children: Array.isArray(r.children) ? normalizeNodes(r.children) : [],
    });
  }
  return out;
}
