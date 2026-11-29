// LLM config: the single source of truth for WHICH model each role uses. The backends are fixed: the
// classifier runs on a LOCAL OpenAI-compatible server (local.ts, LM Studio by default) and the healer on
// OPENCODE (opencode.ts, a cloud model through the local opencode server). Only the models and the
// suite location come from the environment.

export interface ClassifierConfig {
  /** Model id exactly as the local server lists it (LM Studio: `lms ls` or GET /v1/models). */
  model: string;
  /**
   * Filesystem root of the external suite under test. A chat completion cannot investigate files the
   * way an agent can, so the local classifier PRE-LOADS the failing spec + its POM from here. Optional:
   * an unset root → classify with no source context (degraded, still works).
   */
  suiteRoot?: string;
  /** POM directories (relative to `suiteRoot`) scanned for the failed locator. Mirrors the healer's `EditableLayer.roots`. */
  pomDirs?: string[];
}

export interface HealerConfig {
  /** opencode model string: `<providerID>/<modelID>`. */
  model: string;
}

export interface LlmConfig {
  classifier: ClassifierConfig;
  healer: HealerConfig;
}

/** Placeholder for the common MLX build — set SHL_CLASSIFIER_MODEL to the exact id you loaded. */
export const DEFAULT_CLASSIFIER_MODEL = "qwen3.6-35b-a3b";
export const DEFAULT_HEALER_MODEL = "anthropic/claude-opus-4-8";

/** Default POM directories scanned for the failed locator when SHL_POM_DIRS is unset. */
const DEFAULT_POM_DIRS = ["poms/", "src/pages/", "src/components/"] as const;

/** Resolve the models + suite location from the environment. */
export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  return {
    classifier: {
      model: env.SHL_CLASSIFIER_MODEL || DEFAULT_CLASSIFIER_MODEL,
      // SHL_E2E_DIR is the var the heal driver already uses, so one env points both roles at the suite.
      suiteRoot: env.SHL_SUITE_DIR ?? env.SHL_E2E_DIR,
      pomDirs: parsePomDirs(env.SHL_POM_DIRS),
    },
    healer: { model: env.SHL_HEALER_MODEL || DEFAULT_HEALER_MODEL },
  };
}

/** Comma-separated SHL_POM_DIRS → trimmed list; falls back to the conventional roots when unset. */
function parsePomDirs(raw: string | undefined): string[] {
  if (!raw) return [...DEFAULT_POM_DIRS];
  const dirs = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return dirs.length > 0 ? dirs : [...DEFAULT_POM_DIRS];
}
