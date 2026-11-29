// The classifier's verdict contract in one place: the system prompt, the verdict JSON schema, the
// parser for the model's reply, and the user message with the failing spec + its page object
// PRE-LOADED (a chat completion cannot investigate files itself), resolved from the suite root the
// host injects via ClassifierConfig.suiteRoot/pomDirs. Imports only node:fs/path + @shl/core.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import { BUCKETS, type Bucket, type FailureBundle, type LlmVerdict } from "@shl/core";
import type { ClassifierConfig } from "./config.js";

/** OpenAI-style structured-output request. */
export type ResponseFormat =
  | { type: "json_object" }
  | {
      type: "json_schema";
      json_schema: { name: string; strict?: boolean; schema: Record<string, unknown> };
    };

const MAX_FILE_BYTES = 64 * 1024; // cap each pre-loaded file so a huge POM can't blow the token budget
const MAX_WALK_NODES = 5000; // bound the suite-tree scan so a giant repo can't hang resolution

// The classifier's instructions — the AUTHORITATIVE spec for bucket semantics. The literal word "json"
// must appear for response_format.
export const CLASSIFIER_SYSTEM_PROMPT = `You are a failure classifier for an end-to-end (Playwright) test suite. You receive a failing test's report plus the source of the failing spec and its page object, and you classify the failure into exactly one of five buckets.

## The 5 buckets

- locator-drift: A UI hook/selector moved or was renamed. The element exists but the test's locator no longer matches. Evidence: timeout waiting for a locator ("waiting for locator(...)", "locator.waitFor: Timeout", toBeVisible/toHaveCount timeout). Other page errors alongside the miss are side effects of it — still locator-drift, NOT real-regression. The one exception is a data crash (see data and Disambiguation).
- timing-flake: Non-deterministic timing; an isolated rerun would pass. Evidence: rerunPassed: true, or a known flake signature with multiple prior occurrences.
- real-regression: A genuine product defect. The element was found (NO locator timeout) but contains the WRONG value or the behavior is incorrect. Evidence: value-mismatch assertion (toBe/toEqual/toHaveText) with a real but incorrect Received value. This is NEVER a timeout.
- environment: Infrastructure/resource problem. A failed fetch, 4xx/5xx response, network error (net::ERR, ERR_), or missing resource. Evidence: network failures with non-2xx responses, console errors about failed resource loads.
- data: Missing/empty/malformed test data. The app fetched data successfully but crashed processing it — a TypeError in the app's own code. Evidence: console errors like "Cannot read properties of undefined/null", "is not a function" — but NO failed network requests (otherwise it is environment).

## Disambiguation

- A locator timeout is locator-drift, never real-regression, even if a console error also appears.
- Data crash beats locator-drift: when the console shows the app's own code throwing while processing data ("Cannot read properties of undefined/null", "is not a function", e.g. in a generator or parser) and NO request failed, the element never rendered BECAUSE of that crash — classify as data, even though the symptom is a locator timeout.
- "data" requires NO network failures; if network requests also failed, it is environment.
- "environment" requires a failed request; if all requests succeeded, look at console errors for a data crash.

## Output format

Respond with ONLY a JSON object, no prose and no markdown fences, in exactly this shape:
{"bucket": "<one of: locator-drift | timing-flake | real-regression | environment | data>", "confidence": <number 0..1>, "evidence": {"rule": "<short reason>", "hits": ["<supporting snippet>", "..."]}}`;

/**
 * The verdict as a JSON Schema, for OpenAI-compatible servers (LM Studio, llama.cpp, vLLM) that do
 * grammar-constrained decoding via `response_format: json_schema`. The bucket enum is BUCKETS from
 * core, so a constrained small model physically cannot emit an unknown bucket.
 */
export const VERDICT_JSON_SCHEMA: ResponseFormat = {
  type: "json_schema",
  json_schema: {
    name: "failure_verdict",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["bucket", "confidence", "evidence"],
      properties: {
        bucket: { type: "string", enum: [...BUCKETS] },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        evidence: {
          type: "object",
          additionalProperties: false,
          required: ["rule", "hits"],
          properties: {
            rule: { type: "string" },
            hits: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  },
};

// ── Parsing the reply ───────────────────────────────────────────────────────────────────────────────

/**
 * Parse the model's reply into a verdict. Inline reasoning is removed first (see stripReasoning), then
 * the first `{` … last `}` slice is parsed, so JSON wrapped in prose or fences still parses. A missing
 * confidence/evidence degrades to safe defaults; no JSON object or a bucket outside BUCKETS throws, and
 * classifyStage2 catches that and falls back to the heuristic verdict.
 */
export function parseVerdict(text: string): LlmVerdict {
  const body = stripReasoning(text);
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end < start) throw new Error("no JSON object found in model response");
  const parsed = JSON.parse(body.slice(start, end + 1));
  if (typeof parsed !== "object" || parsed === null) throw new Error("model response was not a JSON object");
  if (!(BUCKETS as readonly unknown[]).includes(parsed.bucket)) {
    throw new Error(`invalid bucket: ${JSON.stringify(parsed.bucket)}`);
  }
  const ev = parsed.evidence ?? {};
  return {
    bucket: parsed.bucket as Bucket,
    confidence: typeof parsed.confidence === "number" ? Math.min(1, Math.max(0, parsed.confidence)) : 0.5,
    evidence: {
      rule: typeof ev.rule === "string" ? ev.rule : "model",
      hits: Array.isArray(ev.hits) ? ev.hits.filter((h: unknown): h is string => typeof h === "string") : [],
    },
  };
}

/**
 * Remove inline chain-of-thought (`<think>…</think>`, emitted by Qwen3/DeepSeek-R1-style reasoning
 * models when the server doesn't split it into a separate field), so braces in the reasoning can't be
 * mistaken for the verdict. An UNTERMINATED `<think>` (output cut off mid-reasoning) leaves nothing
 * usable, so everything from it onward is dropped and the parse fails cleanly.
 */
export function stripReasoning(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  // Some chat templates put the opening <think> in the PROMPT, so only the closing tag is emitted.
  const orphanClose = out.toLowerCase().lastIndexOf("</think>");
  if (orphanClose !== -1) out = out.slice(orphanClose + "</think>".length);
  return out.replace(/<think>[\s\S]*$/i, "").trim();
}

// ── Building the user message ───────────────────────────────────────────────────────────────────────

/**
 * Returns a builder for the user message: the pre-loaded spec + POM (when resolvable) followed by the
 * compact failure bundle. The suite's `.ts` file list is walked ONCE, on first use, and reused for every
 * failure. File contents are still read per call, so a POM edited between failures is seen fresh.
 */
export function createUserMessageBuilder(cfg: ClassifierConfig): (bundle: FailureBundle) => string {
  const root = cfg.suiteRoot;
  let suite: { files: string[]; byBasename: Map<string, string> } | undefined;
  const index = () => (suite ??= indexSuite(root));

  /** First file under the POM dirs (in order) whose text contains the failed locator, with that text. */
  function findPom(suiteRoot: string, needle: string): { path: string; text: string } | undefined {
    for (const dir of cfg.pomDirs ?? []) {
      const prefix = resolve(suiteRoot, dir) + sep;
      for (const path of index().files) {
        if (!path.startsWith(prefix)) continue;
        const text = safeRead(path);
        if (text?.includes(needle)) return { path, text };
      }
    }
    return undefined;
  }

  return (bundle) => {
    const blocks: string[] = [];
    if (root) {
      const specPath = index().byBasename.get(bundle.specFile);
      const specText = specPath ? safeRead(specPath) : undefined;
      if (specText !== undefined) {
        blocks.push(`### Test File: ${bundle.specFile}\n\`\`\`ts\n${specText}\n\`\`\``);
      }
      const pom = bundle.failedLocator ? findPom(root, bundle.failedLocator) : undefined;
      if (pom) {
        blocks.push(`### Page Object: ${relative(root, pom.path)}\n\`\`\`ts\n${pom.text}\n\`\`\``);
      }
    }
    const sources = blocks.length > 0 ? `## Source Files\n${blocks.join("\n\n")}\n\n` : "";
    return `${sources}## Failure Report\n\`\`\`json\n${JSON.stringify(bundle)}\n\`\`\``;
  };
}

/** The suite's `.ts` files plus a basename → first-path map (the bundle names the spec by basename only). */
function indexSuite(root: string | undefined): { files: string[]; byBasename: Map<string, string> } {
  const files = root ? listTsFiles(root) : [];
  const byBasename = new Map<string, string>();
  for (const f of files) if (!byBasename.has(basename(f))) byBasename.set(basename(f), f);
  return { files, byBasename };
}

/** Read a file, capping size so one large file can't blow the token budget; undefined on any error. */
function safeRead(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8");
    return text.length > MAX_FILE_BYTES ? `${text.slice(0, MAX_FILE_BYTES)}\n/* …truncated… */` : text;
  } catch {
    return undefined;
  }
}

/** Depth-first list of `.ts` files under `root` (absolute paths). Skips noise dirs; node-bounded. */
function listTsFiles(root: string): string[] {
  const out: string[] = [];
  let budget = MAX_WALK_NODES;
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // missing/unreadable dir → nothing under it
    }
    for (const name of entries) {
      if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
      if (budget-- <= 0) return;
      const full = resolve(dir, name);
      let isDir: boolean;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walk(full);
      else if (name.endsWith(".ts")) out.push(full);
    }
  };
  walk(resolve(root));
  return out;
}
