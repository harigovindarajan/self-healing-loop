// @shl/providers — the ONLY home for concrete LLM backends. It depends on @shl/core (the seam
// interfaces) alone and is wired in by the hosts (orchestrator + scripts), never by an adapter.
// The roles are fixed: the classifier runs on a local OpenAI-compatible server, the healer on opencode.
import type { AgentClient, LlmProvider } from "@shl/core";
import { resolveLlmConfig, type LlmConfig } from "./config.js";
import { createOpencodeHealProvider } from "./opencode.js";
import { createLocalClassifierAgent } from "./local.js";

/** Build the Stage-2 classifier backend (local model). */
export function createClassifierAgent(cfg: LlmConfig = resolveLlmConfig()): AgentClient {
  return createLocalClassifierAgent(cfg.classifier);
}

/** Build the healer's hard-repair completion backend (opencode). */
export function createHealProvider(cfg: LlmConfig = resolveLlmConfig()): LlmProvider {
  return createOpencodeHealProvider(cfg.healer);
}

export {
  resolveLlmConfig,
  DEFAULT_CLASSIFIER_MODEL,
  DEFAULT_HEALER_MODEL,
  type LlmConfig,
  type ClassifierConfig,
  type HealerConfig,
} from "./config.js";
export { readLocalEnv, listLocalModels } from "./local.js";
