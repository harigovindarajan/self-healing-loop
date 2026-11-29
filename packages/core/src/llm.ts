// The provider-agnostic LLM seams. These interfaces live in @shl/core (the domain kernel) so that
// the adapters that CONSUME them (classifier, healer) and the leaf that IMPLEMENTS them
// (@shl/providers — local classifier, opencode healer) all reference one canonical definition without
// importing each other. The concrete backend is selected at the host/orchestrator wiring point; no
// adapter ever names a provider or a model. Adding a provider is a new @shl/providers impl, not an
// edit here.
import type { Bucket } from "./bucket.js";
import type { FailureBundle } from "./failure-bundle.js";

// ── Classifier seam (agentic classification) ──────────────────────────────────────────────────────

/** A classifier verdict from an LLM/agent backend. */
export interface LlmVerdict {
  bucket: Bucket;
  confidence: number;
  evidence: { rule: string; hits: string[] };
}

export interface AgentClassificationResult {
  verdict: LlmVerdict;
  /** Resolved `providerID/modelID` the backend actually used. */
  model: string;
  /** Opaque provider-side session/request identifier (carried into provenance). */
  sessionId: string;
}

/**
 * An agent-style classifier backend: it may investigate (read source/POM files) before returning a
 * verdict. `available()` reports whether the backend is configured to serve; `close()` releases any
 * long-lived resource (e.g. a local agent server).
 */
export interface AgentClient {
  classify(bundle: FailureBundle): Promise<AgentClassificationResult>;
  available(): boolean;
  close(): void;
}

// ── Healer seam (plain completion) ────────────────────────────────────────────────────────────────

export interface LlmRequest {
  system: string;
  user: string;
  /** The model id the host routed for this role (provider-specific format). */
  model: string;
}

export interface LlmResponse {
  text: string;
  /** Resolved `providerID/modelID` the backend actually used. */
  model: string;
}

/**
 * A single-shot completion backend for the Healer's hard-repair step. `available()` gates whether the
 * loop attempts an LLM repair at all; a thrown `complete()` is caught upstream and degrades to the
 * KB-ranked candidates, so an unconfigured/failing provider never crashes the heal loop.
 */
export interface LlmProvider {
  available(): boolean;
  complete(req: LlmRequest): Promise<LlmResponse>;
}
