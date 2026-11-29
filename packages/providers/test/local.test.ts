import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FailureBundle } from "@shl/core";
import {
  createLocalClassifierAgent,
  readLocalEnv,
  DEFAULT_LOCAL_BASE_URL,
  type ChatClient,
  type ChatParams,
} from "../src/local.js";
import { parseVerdict, stripReasoning } from "../src/prompt.js";
import type { ClassifierConfig } from "../src/config.js";

// ── A fake OpenAI-compatible client: records the request and returns a scripted response (or throws). ─
interface FakeOpts {
  content?: string | null;
  id?: string;
  error?: Error;
  onParams?: (p: ChatParams) => void;
  reasoning?: string;
}
function fakeClient(opts: FakeOpts = {}): ChatClient {
  return {
    chat: {
      completions: {
        async create(params) {
          opts.onParams?.(params);
          if (opts.error) throw opts.error;
          return {
            id: opts.id ?? "chatcmpl-1",
            choices: [{ message: { content: opts.content ?? "", reasoning_content: opts.reasoning } }],
          };
        },
      },
    },
  };
}

const VALID = JSON.stringify({
  bucket: "locator-drift",
  confidence: 0.91,
  evidence: { rule: "timeout waiting for locator", hits: ["#restartButton"] },
});

function bundle(over: Partial<FailureBundle> = {}): FailureBundle {
  return {
    failureId: "f-local",
    testId: "typing.spec.ts > restarts the test",
    specFile: "typing.spec.ts",
    title: "restarts the test",
    status: "timedOut",
    error: { message: "locator.waitFor: Timeout 30000ms waiting for locator('#restartButton')" },
    failedLocator: "#restartButton",
    retries: 0,
    consoleErrors: [],
    networkFailures: [],
    artifacts: {},
    createdAt: "2026-06-10T00:00:00.000Z",
    ...over,
  };
}

const baseCfg: ClassifierConfig = { model: "qwen3.6-35b-a3b" };

// ── settings ────────────────────────────────────────────────────────────────────────────────────────

test("readLocalEnv: defaults to LM Studio on :1234 with a json_schema response format", () => {
  const e = readLocalEnv({});
  assert.equal(e.baseURL, DEFAULT_LOCAL_BASE_URL);
  assert.equal(e.baseURL, "http://localhost:1234/v1");
  assert.equal(e.apiKey, "lm-studio");
  assert.equal(e.responseFormat, "json_schema");
  assert.equal(e.timeoutMs, 120_000);
  assert.equal(e.maxTokens, 4096);
});

test("readLocalEnv: honours overrides and strips a trailing slash from the base URL", () => {
  const e = readLocalEnv({
    SHL_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1/",
    SHL_LOCAL_API_KEY: "k",
    SHL_LOCAL_TIMEOUT_MS: "300000",
    SHL_LOCAL_MAX_TOKENS: "8192",
    SHL_LOCAL_RESPONSE_FORMAT: "NONE",
  });
  assert.equal(e.baseURL, "http://127.0.0.1:8080/v1");
  assert.equal(e.apiKey, "k");
  assert.equal(e.timeoutMs, 300_000);
  assert.equal(e.maxTokens, 8192);
  assert.equal(e.responseFormat, "none");
});

test("readLocalEnv: rejects malformed values (fail fast, not silent heuristic fallback)", () => {
  assert.throws(() => readLocalEnv({ SHL_LOCAL_BASE_URL: "not a url" }), /not a valid URL/);
  assert.throws(() => readLocalEnv({ SHL_LOCAL_TIMEOUT_MS: "-5" }), /positive integer/);
  assert.throws(() => readLocalEnv({ SHL_LOCAL_MAX_TOKENS: "lots" }), /positive integer/);
  assert.throws(() => readLocalEnv({ SHL_LOCAL_RESPONSE_FORMAT: "xml" }), /expected json_schema/);
});

// ── stripReasoning ──────────────────────────────────────────────────────────────────────────────────

test("stripReasoning: removes <think> blocks, orphan closers and unterminated reasoning", () => {
  assert.equal(stripReasoning(`<think>maybe {bucket: x}</think>\n${VALID}`), VALID);
  assert.equal(stripReasoning(`reasoning {with braces}</think>${VALID}`), VALID); // opener was in the prompt
  assert.equal(stripReasoning(`<think>cut off mid {thought`), "");
  assert.equal(stripReasoning(VALID), VALID);
});

// ── parseVerdict ────────────────────────────────────────────────────────────────────────────────────

test("parseVerdict: tolerates prose/fences, defaults missing fields, clamps confidence", () => {
  const v = parseVerdict('Here you go:\n```json\n{"bucket": "data", "confidence": 1.7}\n```');
  assert.deepEqual(v, { bucket: "data", confidence: 1, evidence: { rule: "model", hits: [] } });
  assert.equal(parseVerdict('{"bucket": "environment"}').confidence, 0.5);
});

test("parseVerdict: rejects a bucket outside BUCKETS (caller degrades to heuristics)", () => {
  assert.throws(() => parseVerdict('{"bucket": "flaky", "confidence": 0.9}'), /invalid bucket: "flaky"/);
  assert.throws(() => parseVerdict('{"confidence": 0.9}'), /invalid bucket/);
});

// ── classifier ──────────────────────────────────────────────────────────────────────────────────────

test("classifier: available() is true once constructed with an injected client", () => {
  const agent = createLocalClassifierAgent(baseCfg, { client: fakeClient(), env: {} });
  assert.equal(agent.available(), true);
  agent.close();
});

test("classifier: parses a valid verdict and reports local/<model>", async () => {
  const agent = createLocalClassifierAgent(baseCfg, {
    client: fakeClient({ content: VALID, id: "abc" }),
    env: {},
  });
  const result = await agent.classify(bundle());
  assert.equal(result.verdict.bucket, "locator-drift");
  assert.equal(result.verdict.confidence, 0.91);
  assert.deepEqual(result.verdict.evidence.hits, ["#restartButton"]);
  assert.equal(result.model, "local/qwen3.6-35b-a3b");
  assert.equal(result.sessionId, "abc");
});

test("classifier: strips inline <think> reasoning before parsing the verdict", async () => {
  const agent = createLocalClassifierAgent(baseCfg, {
    client: fakeClient({ content: `<think>is it {data}? no — a locator timeout.</think>\n${VALID}` }),
    env: {},
  });
  const result = await agent.classify(bundle());
  assert.equal(result.verdict.bucket, "locator-drift");
});

test("classifier: sends the routed model, system prompt, bundle and a json_schema bucket enum", async () => {
  let captured: ChatParams | undefined;
  const agent = createLocalClassifierAgent(baseCfg, {
    client: fakeClient({ content: VALID, onParams: (p) => (captured = p) }),
    env: {},
  });
  await agent.classify(bundle());
  assert.ok(captured, "create() was called");
  assert.equal(captured!.model, "qwen3.6-35b-a3b"); // local servers route by model id, not deployment
  assert.equal(captured!.max_tokens, 4096);
  assert.equal(captured!.messages[0]!.role, "system");
  assert.match(captured!.messages[0]!.content, /locator-drift/);
  assert.match(captured!.messages[1]!.content, /f-local/);
  const rf = captured!.response_format;
  assert.equal(rf?.type, "json_schema");
  const schema = rf?.type === "json_schema" ? rf.json_schema.schema : {};
  const bucketEnum = (schema as any).properties.bucket.enum as string[];
  assert.deepEqual(
    [...bucketEnum].sort(),
    ["data", "environment", "locator-drift", "real-regression", "timing-flake"],
  );
});

test("classifier: SHL_LOCAL_RESPONSE_FORMAT selects json_object or omits response_format", async () => {
  for (const [mode, expected] of [["json_object", "json_object"], ["none", undefined]] as const) {
    let captured: ChatParams | undefined;
    const agent = createLocalClassifierAgent(baseCfg, {
      client: fakeClient({ content: VALID, onParams: (p) => (captured = p) }),
      env: { SHL_LOCAL_RESPONSE_FORMAT: mode },
    });
    await agent.classify(bundle());
    assert.equal(captured!.response_format?.type, expected);
    if (expected === undefined) assert.equal("response_format" in captured!, false);
  }
});

test("classifier: pre-loads the spec + POM contents from the suite root", async () => {
  const root = mkdtempSync(join(tmpdir(), "shl-local-suite-"));
  try {
    mkdirSync(join(root, "specs"), { recursive: true });
    mkdirSync(join(root, "poms"), { recursive: true });
    writeFileSync(join(root, "specs", "typing.spec.ts"), "// SPEC_MARKER\ntest('restarts', async () => {});");
    writeFileSync(join(root, "poms", "typing.page.ts"), "export class TypingPage { restart = '#restartButton'; /* POM_MARKER */ }");

    let captured: ChatParams | undefined;
    const agent = createLocalClassifierAgent(
      { ...baseCfg, suiteRoot: root, pomDirs: ["poms/"] },
      { client: fakeClient({ content: VALID, onParams: (p) => (captured = p) }), env: {} },
    );
    await agent.classify(bundle());
    const user = captured!.messages[1]!.content;
    assert.match(user, /SPEC_MARKER/);
    assert.match(user, /POM_MARKER/);
    assert.match(user, /### Page Object: poms\/typing\.page\.ts/);

    // The file list is cached, but contents are read per call: an edited POM is seen on the next failure.
    writeFileSync(join(root, "poms", "typing.page.ts"), "export class TypingPage { restart = '#restartButton'; /* EDITED */ }");
    await agent.classify(bundle());
    assert.match(captured!.messages[1]!.content, /EDITED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("classifier: rejects on malformed / reasoning-only output (caller degrades to heuristics)", async () => {
  const garbage = createLocalClassifierAgent(baseCfg, { client: fakeClient({ content: "nope" }), env: {} });
  await assert.rejects(() => garbage.classify(bundle()), /no JSON object/i);
  const truncated = createLocalClassifierAgent(baseCfg, {
    client: fakeClient({ content: "<think>still thinking about {the bucket" }),
    env: {},
  });
  await assert.rejects(() => truncated.classify(bundle()), /no JSON object/i);
});

test("classifier: constrained output that LM Studio routed into reasoning_content is still parsed", async () => {
  const agent = createLocalClassifierAgent(baseCfg, { client: fakeClient({ content: "", reasoning: VALID }), env: {} });
  assert.equal((await agent.classify(bundle())).verdict.bucket, "locator-drift");
  // Unconstrained (SHL_LOCAL_RESPONSE_FORMAT=none), the reasoning channel is thinking, never the verdict.
  const free = createLocalClassifierAgent(baseCfg, {
    client: fakeClient({ content: "", reasoning: VALID }),
    env: { SHL_LOCAL_RESPONSE_FORMAT: "none" },
  });
  await assert.rejects(() => free.classify(bundle()), /no JSON object/i);
});

test("classifier: propagates a connection error (server down → caller degrades to heuristics)", async () => {
  const agent = createLocalClassifierAgent(baseCfg, {
    client: fakeClient({ error: new Error("connect ECONNREFUSED 127.0.0.1:1234") }),
    env: {},
  });
  await assert.rejects(() => agent.classify(bundle()), /ECONNREFUSED/);
});

test("classifier: times out per SHL_LOCAL_TIMEOUT_MS", async () => {
  const hanging: ChatClient = {
    chat: { completions: { create: () => new Promise(() => {}) } },
  };
  const agent = createLocalClassifierAgent(baseCfg, {
    client: hanging,
    env: { SHL_LOCAL_TIMEOUT_MS: "20" },
  });
  await assert.rejects(() => agent.classify(bundle()), /timed out after 20ms/);
});
