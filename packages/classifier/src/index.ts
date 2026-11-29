export { classify, type Classification } from "./heuristics.js";
export {
  confusionMatrix,
  formatConfusion,
  gate1Failures,
  GATE1,
  type Prediction,
  type ConfusionResult,
} from "./confusion.js";

export {
  classifyStage2,
  type Stage2Deps,
  type Thresholds,
  DEFAULT_THRESHOLDS,
} from "./classify2.js";
// The agentic-classifier seam now lives in @shl/core (so @shl/providers can implement it without an
// adapter→adapter edge); re-exported here for consumers that import it from the classifier.
export type { AgentClient, AgentClassificationResult, LlmVerdict } from "@shl/core";
export { failureSignature } from "./signature.js";
export {
  serializeLabelled,
  labelledFilename,
  type LabelledBundle,
} from "./corpus.js";
export type {
  Stage2Classification,
  Stage2Source,
  Route,
  Provenance,
} from "./types.js";
