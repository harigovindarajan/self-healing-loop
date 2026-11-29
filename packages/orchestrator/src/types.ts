/**
 * Orchestrator types — the FSM's states, the run context that flows through them, and the fully
 * INJECTED dependency surface (every adapter + the persistence seam + the kill switch + the token
 * meter) so the whole machine is offline-testable with fakes.
 *
 * @shl/orchestrator is the ONE package allowed to see multiple adapters (dependency-cruiser exempts
 * it). It therefore imports the real public types of @shl/classifier, @shl/router, @shl/healer,
 * @shl/reviewer and @shl/publisher here, and wires them in {@link ./fsm}. Tests pass fakes that
 * satisfy these same structural seams, so no network and no DB are touched.
 *
 * Refinements baked in:
 *   A — thresholds are an injected value ({@link OrchestratorConfig.thresholds}), never a module
 *       constant; they are passed down to the classifier (heuristic/human/auto floors) and the
 *       router (human/auto floors), so one dial moves the whole pipeline.
 *   C — full provenance ({model, promptHash, crossModel?, traceId, confidence, diff, priorHeals,
 *       reviewer}) is carried UNTRIMMED classify -> route -> heal -> review -> publish and into the
 *       persisted rows. Nothing here drops a field.
 */
import type { FailureBundle, Bucket } from "@shl/core";
import type { Stage2Classification, Stage2Deps, Thresholds } from "@shl/classifier";
import type { Route2, RouterThresholds } from "@shl/router";
import type { HealInput, HealDeps, HealResult } from "@shl/healer";
import type { ReviewResult, GuardrailContext } from "@shl/reviewer";
import type { PublishPayload, PublishOptions, PublishResult } from "@shl/publisher";
import type { LoopPersistence } from "./persistence.js";

/**
 * The FSM's states. The happy path is the left spine; the lane split after ROUTED fans out into the
 * four executors, and there are three terminals besides DONE for the non-healing outcomes.
 *
 *   INGESTED -> CLASSIFYING -> ROUTED -> (HEALING | QUARANTINED | TICKETED | BLOCKED)
 *            -> REVIEWING -> PUBLISHING -> PERSISTED -> DONE
 *
 *   terminals: DONE | HUMAN_ESCALATED | SKIPPED | ABORTED_KILLED
 */
export type State =
  | "INGESTED"
  | "CLASSIFYING"
  | "ROUTED"
  | "HEALING"
  | "QUARANTINED"
  | "TICKETED"
  | "BLOCKED"
  | "REVIEWING"
  | "PUBLISHING"
  | "PERSISTED"
  | "DONE"
  | "HUMAN_ESCALATED"
  | "SKIPPED"
  | "ABORTED_KILLED";

/** The terminal states the machine can halt in. */
export const TERMINALS: ReadonlySet<State> = new Set<State>([
  "DONE",
  "HUMAN_ESCALATED",
  "SKIPPED",
  "ABORTED_KILLED",
]);

/** Thresholds calibration (refinement A) shared by classifier + router; passed, never mutated. */
export interface OrchestratorThresholds {
  /** Classifier bands: heuristic floor (skip LLM), human floor, auto floor. */
  classifier: Thresholds;
  /** Router bands: human floor + auto floor (a structural subset of the classifier bands). */
  router: RouterThresholds;
}

/** The injected kill switch — env flag OR a DB-backed flag; either trips ABORTED_KILLED. */
export interface KillSwitch {
  /** Truthy `process.env.PLAYWRIGHT_AGENTS_DISABLE` → kill. Read fresh on EVERY transition. */
  envDisabled(): boolean;
  /** Injected DB-backed disable flag (e.g. a config row); resolves true when disabled. */
  dbFlag(): Promise<boolean>;
}

/**
 * Per-attempt token meter (refinement A: an injected ceiling, default 50000). The classifier and
 * healer don't report token usage, so the orchestrator estimates the cost of each model-spending
 * step via {@link estimate} and debits it from the budget BEFORE the call. When a step's estimated
 * cost would breach the ceiling, the orchestrator escalates to a human INSTEAD of spending — it
 * never makes another model call once the budget is exhausted.
 */
export interface TokenMeter {
  /** Estimated token cost of a step, given a short label and the text it will process. */
  estimate(step: "classify" | "heal", text: string): number;
}

/** Default per-attempt token ceiling. Injected (OrchestratorConfig.tokenBudget) defaults to this. */
export const DEFAULT_TOKEN_BUDGET = 50_000;

/** Default token estimator: ~4 chars/token, with a small fixed prompt overhead per step. */
export const defaultTokenMeter: TokenMeter = {
  estimate(_step, text) {
    return 512 + Math.ceil((text?.length ?? 0) / 4);
  },
};

/**
 * The adapter seams the orchestrator drives. Each is the real public function of its package, so a
 * production wiring passes the real adapter and a test passes a fake with the same signature. The
 * orchestrator owns the COMPOSITION; the seams own the behaviour.
 */
export interface OrchestratorDeps {
  /** Stage-2 classifier. Production: @shl/classifier `classifyStage2`. */
  classify(bundle: FailureBundle, deps: Stage2Deps): Promise<Stage2Classification>;
  /** Pure router. Production: @shl/router `route`. */
  route(input: { bucket: Bucket; confidence: number }, thresholds: RouterThresholds): Route2;
  /** Shadow healer. Production: @shl/healer `heal`. */
  heal(input: HealInput, deps: HealDeps): Promise<HealResult>;
  /** Guardrail-composing reviewer. Production: @shl/reviewer `review`. */
  review(ctx: GuardrailContext): Promise<ReviewResult>;
  /** Draft-PR publisher. Production: @shl/publisher `publish`. */
  publish(payload: PublishPayload, options: PublishOptions): Promise<PublishResult>;

  /** Stage-2 classifier dependencies (LLM provider, KB) — injected so tests are offline. */
  classifierDeps: Omit<Stage2Deps, "thresholds">;
  /** Healer dependencies (MCP transport, spec runner, patch writer, provider, KB). */
  healerDeps: HealDeps;
  /**
   * Builds the reviewer's GuardrailContext from the heal result + classification. The orchestrator
   * does the wiring (it sees both adapters); this seam lets a test supply the loop accessor / rerun
   * / kill-signal capabilities the guardrails need without the orchestrator importing @shl/db here.
   */
  buildGuardrailContext(args: GuardrailContextArgs): GuardrailContext;
  /** Publish options (baseDir, github seam, openPr flag …) — injected so the write is hermetic. */
  publishOptions: PublishOptions;
  /** Append-only persistence (classifications + heals). Injected so offline tests use a fake. */
  persistence: LoopPersistence;
  /** Kill switch read at the top of EVERY transition. */
  killSwitch: KillSwitch;
}

/** Inputs the orchestrator hands the GuardrailContext builder. */
export interface GuardrailContextArgs {
  bundle: FailureBundle;
  classification: Stage2Classification;
  heal: HealResult;
}

/** Run-level configuration (all injected; refinement A). */
export interface OrchestratorConfig {
  thresholds: OrchestratorThresholds;
  /** Per-attempt token ceiling; defaults to {@link DEFAULT_TOKEN_BUDGET}. */
  tokenBudget?: number;
  /** Token meter; defaults to {@link defaultTokenMeter}. */
  tokenMeter?: TokenMeter;
}

/**
 * The mutable run context threaded through the machine. Each transition reads the previous step's
 * output off this object and writes its own. `provenance` is the refinement-C trail, never trimmed.
 */
export interface RunContext {
  readonly bundle: FailureBundle;
  state: State;
  /** Remaining per-attempt token budget; decremented in CLASSIFYING + HEALING. */
  tokensRemaining: number;
  classification?: Stage2Classification;
  routeDecision?: Route2;
  heal?: HealResult;
  review?: ReviewResult;
  publishResult?: PublishResult;
  /** Why the run stopped where it did (terminal reason / lane note). Surfaced in the result. */
  reason?: string;
  /** The ordered audit trail of states the machine visited — proof of the path taken. */
  readonly trail: State[];
}

/** The final, read-only outcome the orchestrator returns. */
export interface RunResult {
  /** The terminal state the machine halted in. */
  state: State;
  /** Human-readable reason for that terminus. */
  reason: string;
  /** The full ordered state trail (every state the run visited, in order). */
  trail: State[];
  /** Tokens left in the per-attempt budget when the run halted. */
  tokensRemaining: number;
  classification?: Stage2Classification;
  routeDecision?: Route2;
  heal?: HealResult;
  review?: ReviewResult;
  publishResult?: PublishResult;
}
