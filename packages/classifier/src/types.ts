import type { Classification } from "./heuristics.js";

export type Stage2Source = "heuristic" | "agent";

export type Route = "human";

export interface Provenance {
  model: string;
  promptHash: string;
  sessionId?: string;
}

export interface Stage2Classification extends Classification {
  source: Stage2Source;
  route?: Route;
  provenance: Provenance;
}
