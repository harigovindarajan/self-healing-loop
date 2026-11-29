/**
 * @shl/orchestrator — the only package permitted to wire all adapters together. It drives the
 * end-to-end self-healing loop as a hand-rolled FSM (no LangGraph/CrewAI):
 *
 *   Collector → Classifier → Router → (Healer | Quarantine | Ticket | Block) → Reviewer →
 *   Publisher → @shl/db, with a kill switch checked on every transition, a per-attempt token
 *   budget, injected thresholds (refinement A), and full provenance carried end-to-end
 *   (refinement C).
 *
 * Two entrypoints:
 *   - {@link runLoop} — the machine itself, every dependency injected. This is what the unit tests
 *     drive with fakes (offline: no network, no DB).
 *   - {@link wireDefaultDeps} — a convenience that binds the REAL adapter functions
 *     (@shl/classifier.classifyStage2, @shl/router.route, @shl/healer.heal, @shl/reviewer.review,
 *     @shl/publisher.publish) and the lazy loop-role persistence, so production has a single
 *     wiring point. The classifier provider / KB, healer deps, guardrail-context builder, publish
 *     options and kill switch are still passed in by the caller — the orchestrator owns the
 *     COMPOSITION, the caller owns the concrete resources.
 */
export const PACKAGE_NAME = "@shl/orchestrator" as const;

import { classifyStage2 } from "@shl/classifier";
import { route } from "@shl/router";
import { heal } from "@shl/healer";
import { review } from "@shl/reviewer";
import { publish } from "@shl/publisher";
import { loopClient } from "@shl/db";
import type { OrchestratorDeps } from "./types.js";
import { loopPersistence, type LoopPersistence } from "./persistence.js";

export { runLoop } from "./fsm.js";

export {
  TERMINALS,
  DEFAULT_TOKEN_BUDGET,
  defaultTokenMeter,
  type State,
  type RunContext,
  type RunResult,
  type OrchestratorDeps,
  type OrchestratorConfig,
  type OrchestratorThresholds,
  type KillSwitch,
  type TokenMeter,
  type GuardrailContextArgs,
} from "./types.js";

export {
  loopPersistence,
  inMemoryPersistence,
  classificationRowFrom,
  healRowFrom,
  type LoopPersistence,
  type ClassificationRow,
  type HealRow,
} from "./persistence.js";

/**
 * The non-adapter slice of {@link OrchestratorDeps} the CALLER must still supply: the concrete
 * resources (LLM provider, KB, MCP transport, spec runner, patch writer, guardrail-context builder,
 * publish options, kill switch). {@link wireDefaultDeps} fills in the adapter functions + persistence.
 */
export type ConcreteDeps = Pick<
  OrchestratorDeps,
  "classifierDeps" | "healerDeps" | "buildGuardrailContext" | "publishOptions" | "killSwitch"
> & {
  /** Persistence; defaults to the lazy {@link loopPersistence} over the @shl/db loop role. */
  persistence?: LoopPersistence;
};

/**
 * Bind the real adapter functions + the lazy loop-role persistence into a full {@link OrchestratorDeps}.
 * Importing this module opens NO DB and makes NO network call — `loopClient()` is only resolved on the
 * first persisted row, behind {@link loopPersistence}'s lazy `getPool`. The caller still injects the
 * concrete resources (provider/KB/transport/runner/etc.) so the role/credential boundaries hold.
 */
export function wireDefaultDeps(concrete: ConcreteDeps): OrchestratorDeps {
  return {
    classify: classifyStage2,
    route,
    heal,
    review,
    publish,
    classifierDeps: concrete.classifierDeps,
    healerDeps: concrete.healerDeps,
    buildGuardrailContext: concrete.buildGuardrailContext,
    publishOptions: concrete.publishOptions,
    killSwitch: concrete.killSwitch,
    persistence:
      concrete.persistence ??
      loopPersistence(async () => loopClient() as unknown as {
        query: (sql: string, params: unknown[]) => Promise<unknown>;
      }),
  };
}
