import type { FailureBundle, AgentClient } from "@shl/core";
import { classify, type Classification } from "./heuristics.js";
import type { Stage2Classification } from "./types.js";

export type Thresholds = {
  heuristicFloor: number;
  humanFloor: number;
  autoFloor: number;
};

export const DEFAULT_THRESHOLDS: Thresholds = {
  heuristicFloor: 0.85,
  humanFloor: 0.6,
  autoFloor: 0.85,
};

export interface Stage2Deps {
  agent?: AgentClient;
  thresholds?: Thresholds;
  heuristic?: (bundle: FailureBundle) => Classification;
}

function fromHeuristic(heur: Classification): Stage2Classification {
  return {
    ...heur,
    source: "heuristic",
    provenance: { model: "heuristic", promptHash: "" },
  };
}

export async function classifyStage2(
  bundle: FailureBundle,
  deps: Stage2Deps,
): Promise<Stage2Classification> {
  const t = deps.thresholds ?? DEFAULT_THRESHOLDS;
  const heur = (deps.heuristic ?? classify)(bundle);

  if (heur.confidence >= t.heuristicFloor) return fromHeuristic(heur);

  if (!deps.agent) return fromHeuristic(heur);

  const agent = deps.agent;
  try {
    const result = await agent.classify(bundle);

    const { bucket, confidence, evidence } = result.verdict;
    const classification: Stage2Classification = {
      bucket,
      confidence,
      evidence,
      source: "agent",
      provenance: {
        model: result.model,
        promptHash: result.sessionId,
        sessionId: result.sessionId,
      },
    };
    // Below the human floor the agent's call still stands, but it's flagged for human review.
    if (confidence < t.humanFloor) classification.route = "human";
    return classification;
  } catch {
    return fromHeuristic(heur);
  }
}
