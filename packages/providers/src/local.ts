// Local classifier backend — implements the `AgentClient` seam over any OpenAI-COMPATIBLE server running
// on this machine (LM Studio's MLX server by default, at http://localhost:1234/v1; llama.cpp / vLLM /
// Ollama's /v1 work the same way) via the plain `OpenAI` client with a configurable baseURL. A chat call
// cannot read files on its own, so prompt.ts PRE-LOADS the failing spec + its page object. Tuned
// for small local models:
//   - structured output via `response_format: json_schema` (grammar-constrained — LM Studio rejects
//     `json_object`), so the bucket is an enum the model cannot escape;
//   - `<think>…</think>` reasoning (Qwen3-family) is stripped before the verdict is parsed;
//   - LM Studio's reasoning parser routes a thinking model's grammar-constrained output into
//     `reasoning_content` and leaves `content` empty (seen with Qwen3.6-35B-A3B under json_schema), so
//     with a response_format set an empty `content` falls back to `reasoning_content`;
//   - a larger default token budget (reasoning eats tokens) and a tunable timeout (first call may
//     include a JIT model load).
// The `openai` SDK is imported LAZILY so importing @shl/providers never loads it.
import type { FailureBundle, AgentClient, AgentClassificationResult } from "@shl/core";
import type { ClassifierConfig } from "./config.js";
import { TIMEOUT_MS, withTimeout } from "./shared.js";
import {
  CLASSIFIER_SYSTEM_PROMPT,
  VERDICT_JSON_SCHEMA,
  createUserMessageBuilder,
  parseVerdict,
  type ResponseFormat,
} from "./prompt.js";

// ── Minimal structural type for an OpenAI-compatible chat client ─────────────────────────────────────
// Only the slice we call, so tests can inject a fake; a real `OpenAI` instance is assignable to it.
export interface ChatParams {
  model: string;
  messages: { role: "system" | "user"; content: string }[];
  temperature?: number;
  max_tokens?: number;
  response_format?: ResponseFormat;
}
interface ChatCompletion {
  id: string;
  /** `reasoning_content` is LM Studio's / vLLM's split-out reasoning channel (not in the OpenAI type). */
  choices: { message: { content: string | null; reasoning_content?: string | null } }[];
}
export interface ChatClient {
  chat: { completions: { create(params: ChatParams): Promise<ChatCompletion> } };
}

/** Inject a fake client (offline tests) and/or override the env source. */
interface LocalDeps {
  client?: ChatClient;
  env?: NodeJS.ProcessEnv;
}

type LocalResponseFormat = "json_schema" | "json_object" | "none";

export interface LocalEnv {
  baseURL: string;
  apiKey: string;
  timeoutMs: number;
  maxTokens: number;
  responseFormat: LocalResponseFormat;
}

export const DEFAULT_LOCAL_BASE_URL = "http://localhost:1234/v1";
const DEFAULT_LOCAL_MAX_TOKENS = 4096;

/**
 * Read + validate the local connection settings. Everything has a default (LM Studio on :1234), so
 * no setting is required; a malformed value fails fast at construction instead of
 * silently degrading every classification to heuristics.
 */
export function readLocalEnv(env: NodeJS.ProcessEnv): LocalEnv {
  const baseURL = (env.SHL_LOCAL_BASE_URL ?? DEFAULT_LOCAL_BASE_URL).replace(/\/+$/, "");
  try {
    new URL(baseURL);
  } catch {
    throw new Error(`SHL_LOCAL_BASE_URL is not a valid URL: ${baseURL}`);
  }
  const rf = (env.SHL_LOCAL_RESPONSE_FORMAT ?? "json_schema").toLowerCase();
  if (rf !== "json_schema" && rf !== "json_object" && rf !== "none") {
    throw new Error(
      `SHL_LOCAL_RESPONSE_FORMAT=${env.SHL_LOCAL_RESPONSE_FORMAT} — expected json_schema, json_object or none`,
    );
  }
  return {
    baseURL,
    // LM Studio ignores the key, but the OpenAI client refuses to construct without one.
    apiKey: env.SHL_LOCAL_API_KEY || "lm-studio",
    timeoutMs: positiveInt(env, "SHL_LOCAL_TIMEOUT_MS", TIMEOUT_MS),
    maxTokens: positiveInt(env, "SHL_LOCAL_MAX_TOKENS", DEFAULT_LOCAL_MAX_TOKENS),
    responseFormat: rf,
  };
}

function positiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${key}=${raw} — expected a positive integer`);
  return n;
}

async function buildClient(e: Pick<LocalEnv, "baseURL" | "apiKey">): Promise<ChatClient> {
  const mod = await import("openai");
  const OpenAICtor = (mod.OpenAI ?? (mod as { default?: unknown }).default) as unknown as new (opts: {
    baseURL: string;
    apiKey: string;
    maxRetries?: number;
  }) => ChatClient;
  // No SDK retries: a local server that is down stays down, and classifyStage2 degrades to heuristics.
  return new OpenAICtor({ baseURL: e.baseURL, apiKey: e.apiKey, maxRetries: 0 });
}

function classifierResponseFormat(rf: LocalResponseFormat): ResponseFormat | undefined {
  if (rf === "json_schema") return VERDICT_JSON_SCHEMA;
  if (rf === "json_object") return { type: "json_object" };
  return undefined;
}

/**
 * Agentic-seam classifier over a local OpenAI-compatible server. Construction validates settings but
 * makes no network call; an unreachable server surfaces on `classify()` (caught upstream by
 * classifyStage2, which degrades to the heuristic verdict).
 */
export function createLocalClassifierAgent(cfg: ClassifierConfig, deps: LocalDeps = {}): AgentClient {
  const { timeoutMs, maxTokens, responseFormat, ...conn } = readLocalEnv(deps.env ?? process.env);
  const rf = classifierResponseFormat(responseFormat);
  const userMessage = createUserMessageBuilder(cfg);
  let client: ChatClient | null = deps.client ?? null;

  async function classify(bundle: FailureBundle): Promise<AgentClassificationResult> {
    const c = (client ??= await buildClient(conn));
    const completion = await withTimeout(
      c.chat.completions.create({
        model: cfg.model,
        messages: [
          { role: "system", content: CLASSIFIER_SYSTEM_PROMPT },
          { role: "user", content: userMessage(bundle) },
        ],
        temperature: 0.1,
        max_tokens: maxTokens,
        ...(rf ? { response_format: rf } : {}),
      }),
      timeoutMs,
      `local classification timed out after ${timeoutMs}ms`,
    );
    const msg = completion.choices[0]?.message;
    // Constrained output is only JSON, so the reasoning channel is safe to read when content is empty;
    // unconstrained, it is free-form thinking and must not be parsed as the verdict.
    const text = msg?.content?.trim() ? msg.content : rf ? (msg?.reasoning_content ?? "") : "";
    return {
      verdict: parseVerdict(text),
      model: `local/${cfg.model}`,
      sessionId: completion.id,
    };
  }

  return {
    classify,
    available: () => true,
    close() {
      // stateless HTTP client — nothing to release
    },
  };
}

/**
 * The model ids the local server lists (GET /models): a preflight so a down server or a mistyped model
 * id fails once and loudly, instead of every classification quietly falling back to heuristics.
 */
export async function listLocalModels(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const { baseURL, apiKey } = readLocalEnv(env);
  let res: Response;
  try {
    res = await fetch(`${baseURL}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
  } catch (e) {
    throw new Error(
      `cannot reach the local server at ${baseURL} (${e instanceof Error ? e.message : e}). ` +
        `Start LM Studio's server (Developer tab → Start, or \`lms server start\`).`,
    );
  }
  if (!res.ok) throw new Error(`GET ${baseURL}/models → HTTP ${res.status}`);
  const body = (await res.json()) as { data?: { id: string }[] };
  return (body.data ?? []).map((m) => m.id);
}
