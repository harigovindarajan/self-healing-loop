/**
 * The orchestrator FSM — a hand-rolled (~200 LoC, NO LangGraph/CrewAI) state machine wiring all 8
 * components end-to-end. It is the ONLY package allowed to import multiple adapters.
 *
 * States (happy spine left-to-right, lane fan-out after ROUTED, three non-DONE terminals):
 *
 *   INGESTED -> CLASSIFYING -> ROUTED -> (HEALING | QUARANTINED | TICKETED | BLOCKED)
 *            -> REVIEWING -> PUBLISHING -> PERSISTED -> DONE
 *   terminals: DONE | HUMAN_ESCALATED | SKIPPED | ABORTED_KILLED
 *
 * Three cross-cutting invariants, checked structurally on EVERY transition:
 *   1. KILL SWITCH — read at the TOP of every transition (env `PLAYWRIGHT_AGENTS_DISABLE` OR the
 *      injected DB flag). A trip routes immediately to ABORTED_KILLED, before any model call / DB
 *      write / file write of that transition runs.
 *   2. TOKEN BUDGET — a per-attempt ceiling (injected, default 50000) debited BEFORE the two
 *      model-spending steps (CLASSIFYING, HEALING). If the next step's estimated cost would breach
 *      the budget, the run escalates to HUMAN_ESCALATED and makes NO further model call.
 *   3. FULL PROVENANCE — the refinement-C trail flows classify -> route -> heal -> review ->
 *      publish and into both persisted rows, untrimmed.
 *
 * Routing safety: the Router maps `real-regression -> block`, `timing-flake -> quarantine`,
 * `environment|data -> ticket`, `locator-drift -> heal`. Only the `heal` lane enters the
 * REVIEW/PUBLISH spine; a real regression therefore NEVER reaches the Healer (it terminates at
 * BLOCKED). A low-confidence heal is downgraded by the Router itself to `quarantine` + needsHuman.
 */
import type { FailureBundle } from "@shl/core";
import type { Stage2Deps, Stage2Classification } from "@shl/classifier";
import type { HealInput, HealResult } from "@shl/healer";
import type {
  PublishPayload,
  HealProvenance as PublisherProvenance,
  PriorHeal as PublisherPriorHeal,
} from "@shl/publisher";
import {
  type State,
  type RunContext,
  type RunResult,
  type OrchestratorDeps,
  type OrchestratorConfig,
  type TokenMeter,
  DEFAULT_TOKEN_BUDGET,
  defaultTokenMeter,
} from "./types.js";
import { classificationRowFrom, healRowFrom } from "./persistence.js";

/**
 * Run one failure through the loop. Resolves to the terminal {@link RunResult}; never throws on an
 * expected lane (block / ticket / quarantine / escalation) — those are terminal states, not errors.
 */
export async function runLoop(
  bundle: FailureBundle,
  deps: OrchestratorDeps,
  config: OrchestratorConfig,
): Promise<RunResult> {
  const tokenBudget = config.tokenBudget ?? DEFAULT_TOKEN_BUDGET;
  const meter = config.tokenMeter ?? defaultTokenMeter;

  const ctx: RunContext = {
    bundle,
    state: "INGESTED",
    tokensRemaining: tokenBudget,
    trail: ["INGESTED"],
  };

  // The transition table. Each entry is the work done WHILE IN that state; it returns the next
  // state (or KILLED). The kill switch is checked before EVERY entry runs (see the driver loop).
  // Terminal states have no entry and end the loop.
  while (!isTerminal(ctx.state)) {
    // 1. KILL SWITCH at the top of every transition.
    if (await tripped(deps)) {
      enter(ctx, "ABORTED_KILLED", "kill switch tripped (PLAYWRIGHT_AGENTS_DISABLE or DB flag)");
      break;
    }

    let next: State;
    switch (ctx.state) {
      case "INGESTED":
        next = "CLASSIFYING";
        break;
      case "CLASSIFYING":
        next = await doClassify(ctx, deps, config, meter);
        break;
      case "ROUTED":
        next = doRoute(ctx, deps, config);
        break;
      case "HEALING":
        next = await doHeal(ctx, deps, meter);
        break;
      case "REVIEWING":
        next = await doReview(ctx, deps);
        break;
      case "PUBLISHING":
        next = await doPublish(ctx, deps);
        break;
      case "PERSISTED":
        next = "DONE";
        break;
      default:
        // QUARANTINED / TICKETED / BLOCKED are reached via enter() and are terminal in this loop;
        // they never run an entry. This guards against an unhandled non-terminal state.
        next = "SKIPPED";
        ctx.reason ??= `no transition defined for ${ctx.state}`;
    }

    enter(ctx, next);
  }

  return {
    state: ctx.state,
    reason: ctx.reason ?? ctx.state,
    trail: ctx.trail,
    tokensRemaining: ctx.tokensRemaining,
    classification: ctx.classification,
    routeDecision: ctx.routeDecision,
    heal: ctx.heal,
    review: ctx.review,
    publishResult: ctx.publishResult,
  };
}

/** CLASSIFYING: debit the token budget, then run Stage-2; persist the classifications row. */
async function doClassify(
  ctx: RunContext,
  deps: OrchestratorDeps,
  config: OrchestratorConfig,
  meter: TokenMeter,
): Promise<State> {
  // 2. TOKEN BUDGET — debit BEFORE the (possible) model call. Exhaustion → human, no call made.
  const cost = meter.estimate("classify", classifyText(ctx.bundle));
  if (cost > ctx.tokensRemaining) {
    ctx.reason = `token budget exhausted before classify (need ${cost}, have ${ctx.tokensRemaining})`;
    return "HUMAN_ESCALATED";
  }
  ctx.tokensRemaining -= cost;

  const classifierDeps: Stage2Deps = {
    ...deps.classifierDeps,
    thresholds: config.thresholds.classifier,
  };
  const classification = await deps.classify(ctx.bundle, classifierDeps);
  ctx.classification = classification;

  // Persist the classification (append/upsert via the loop role). Full provenance into evidence.
  await deps.persistence.saveClassification(
    classificationRowFrom(ctx.bundle.failureId, ctx.bundle.testId, classification),
  );

  // The classifier's own escalation (low confidence / model conflict) short-circuits to a human.
  if (classification.route === "human") {
    ctx.reason = "classifier escalated to human (route=human)";
    return "HUMAN_ESCALATED";
  }
  return "ROUTED";
}

/** ROUTED: pure routing → the lane. Only `heal` continues the spine; the rest are terminal lanes. */
function doRoute(ctx: RunContext, deps: OrchestratorDeps, config: OrchestratorConfig): State {
  const c = ctx.classification!;
  const decision = deps.route(
    { bucket: c.bucket, confidence: c.confidence },
    config.thresholds.router,
  );
  ctx.routeDecision = decision;

  switch (decision.route) {
    case "heal":
      // A heal we aren't confident in is downgraded by the Router to `quarantine`, so reaching the
      // `heal` lane already means confidence ≥ humanFloor. needsHuman can still be false here.
      return "HEALING";
    case "quarantine":
      ctx.reason = decision.needsHuman
        ? "quarantined: low-confidence heal downgraded, human to follow"
        : "quarantined: timing-flake isolated from the build";
      return "QUARANTINED";
    case "block":
      // real-regression: the app genuinely broke. NEVER heals — terminate at BLOCKED.
      ctx.reason = "blocked: real regression, PR blocked (no heal attempted)";
      return "BLOCKED";
    case "ticket":
      ctx.reason = `ticketed: ${c.bucket} handed to a human owner`;
      return "TICKETED";
    default: {
      const _exhaustive: never = decision.route;
      ctx.reason = `unknown route ${String(_exhaustive)}`;
      return "SKIPPED";
    }
  }
}

/** HEALING: debit tokens, run the shadow healer. No accepted patch → human (nothing to review). */
async function doHeal(
  ctx: RunContext,
  deps: OrchestratorDeps,
  meter: TokenMeter,
): Promise<State> {
  const c = ctx.classification!;

  // 2. TOKEN BUDGET — debit BEFORE the heal's (possible) model call. Exhaustion → human, no call.
  const cost = meter.estimate("heal", c.evidence.hits.join(" ") + ctx.bundle.error.message);
  if (cost > ctx.tokensRemaining) {
    ctx.reason = `token budget exhausted before heal (need ${cost}, have ${ctx.tokensRemaining})`;
    return "HUMAN_ESCALATED";
  }
  ctx.tokensRemaining -= cost;

  const heal = await deps.heal(healInputFrom(ctx.bundle, c), deps.healerDeps);
  ctx.heal = heal;

  if (!heal.accepted) {
    // No within-cap, green, non-masking patch (incl. the masksBug case the Healer already declined).
    ctx.reason = heal.masksBug
      ? "healer declined: clean-app rerun passed (heal would mask a bug)"
      : `healer produced no acceptable patch: ${heal.healOutcome.note ?? "no candidate"}`;
    return "HUMAN_ESCALATED";
  }
  return "REVIEWING";
}

/** REVIEWING: compose the guardrails over the heal. Rejection re-routes per the guardrail action. */
async function doReview(ctx: RunContext, deps: OrchestratorDeps): Promise<State> {
  const review = await deps.review(
    deps.buildGuardrailContext({
      bundle: ctx.bundle,
      classification: ctx.classification!,
      heal: ctx.heal!,
    }),
  );
  ctx.review = review;

  if (review.approved) return "PUBLISHING";

  // A rejecting guardrail re-routes the case by its action (refinement: the Reviewer decides, the
  // orchestrator obeys). heal-masks-a-bug rejects with `reroute` → BLOCKED (it's a real regression
  // in disguise); a tripped kill-switch guardrail aborts; the rest land on the matching terminal.
  ctx.reason = `reviewer rejected by ${review.rejectedBy ?? "(unknown)"}: ${review.reason ?? "no reason"}`;
  switch (review.action) {
    case "abort":
      return "ABORTED_KILLED";
    case "block":
    case "reroute":
      // A masking heal (guardrail 6) re-routes to BLOCKED: the failure is a real bug, not drift.
      return "BLOCKED";
    case "ticket":
      return "TICKETED";
    case "reject":
    default:
      return "HUMAN_ESCALATED";
  }
}

/** PUBLISHING: build the full-provenance payload, write the draft-PR artifact, persist the heal. */
async function doPublish(ctx: RunContext, deps: OrchestratorDeps): Promise<State> {
  const c = ctx.classification!;
  const heal = ctx.heal!;
  const review = ctx.review!;
  const target = healInputFrom(ctx.bundle, c).target;
  const newLocator = newLocatorFrom(heal) ?? target.originalLocator;

  const payload: PublishPayload = {
    healId: heal.healId,
    target: {
      testId: target.testId,
      specFile: target.specFile,
      originalLocator: target.originalLocator,
      newLocator,
      action: ctx.bundle.failedLocator ? "click" : "expect",
    },
    classifier: {
      bucket: c.bucket,
      confidence: c.confidence,
      source: c.source,
      evidence: c.evidence,
    },
    review: {
      approved: review.approved,
      results: review.results,
      action: review.action,
      rejectedBy: review.rejectedBy,
      reason: review.reason,
    },
    provenance: publisherProvenanceFrom(heal.provenance), // FULL, untrimmed (refinement C).
  };

  const publishResult = await deps.publish(payload, deps.publishOptions);
  ctx.publishResult = publishResult;

  // Persist the append-only heals row, carrying the PR number (null in shadow/no-op mode).
  await deps.persistence.saveHeal(
    healRowFrom(
      ctx.bundle.failureId,
      ctx.bundle.testId,
      target.originalLocator,
      newLocator,
      heal,
      publishResult.pr?.number ?? null,
    ),
  );

  ctx.reason = `published draft-PR artifact at ${publishResult.path}`;
  return "PERSISTED";
}

// --- helpers -----------------------------------------------------------------------------------

/** Has the kill switch tripped? env flag OR injected DB flag. Read fresh on every transition. */
async function tripped(deps: OrchestratorDeps): Promise<boolean> {
  if (deps.killSwitch.envDisabled()) return true;
  return deps.killSwitch.dbFlag();
}

/** Record a state transition: set the state, append to the trail, attach an optional reason. */
function enter(ctx: RunContext, state: State, reason?: string): void {
  ctx.state = state;
  ctx.trail.push(state);
  if (reason) ctx.reason = reason;
}

function isTerminal(state: State): boolean {
  return (
    state === "DONE" ||
    state === "HUMAN_ESCALATED" ||
    state === "SKIPPED" ||
    state === "ABORTED_KILLED" ||
    state === "QUARANTINED" ||
    state === "TICKETED" ||
    state === "BLOCKED"
  );
}

/** Text fed to the classify-step token estimate (the bundle's classifiable evidence). */
function classifyText(bundle: FailureBundle): string {
  return [
    bundle.error.message,
    bundle.error.stack ?? "",
    bundle.failedLocator ?? "",
    bundle.consoleErrors.join(" "),
  ].join("\n");
}

/** Build the Healer's input from the bundle + classification. POM details come off the bundle. */
function healInputFrom(bundle: FailureBundle, c: Stage2Classification): HealInput {
  const originalLocator = bundle.failedLocator ?? "";
  // The POM target is derived from the spec/test. In shadow mode the Healer reads injected pomText
  // (via healerDeps); the orchestrator supplies the identity + the failing locator.
  return {
    target: {
      testId: bundle.testId,
      specFile: bundle.specFile,
      pomPath: pomPathFor(bundle.specFile),
      pomProperty: "target",
      originalLocator,
    },
    bucket: c.bucket,
    confidence: c.confidence,
    traceId: bundle.artifacts.trace ?? bundle.failureId,
    pomText: "",
  };
}

/** Convention: a spec `settings.spec.ts` is healed via its POM `poms/settings.page.ts`. */
function pomPathFor(specFile: string): string {
  const base = specFile.replace(/\.spec\.ts$/, "");
  return `poms/${base}.page.ts`;
}

/**
 * Adapt the Healer's `HealProvenance` to the Publisher's structural mirror. The two shapes are
 * identical EXCEPT the Healer types `priorHeals` as `unknown[]` (it stays agnostic about the heals
 * schema) while the Publisher types it as `PriorHeal[]`. The orchestrator — the package that sees
 * both adapters — is where that narrowing belongs: every field is carried through UNTRIMMED
 * (refinement C); only `priorHeals` is re-typed to the publisher's row shape (the elements are
 * already `PriorHeal`-shaped heals rows, empty in shadow mode unless injected upstream).
 */
function publisherProvenanceFrom(p: HealResult["provenance"]): PublisherProvenance {
  return {
    model: p.model,
    promptHash: p.promptHash,
    crossModel: p.crossModel,
    traceId: p.traceId,
    confidence: p.confidence,
    diff: p.diff,
    priorHeals: p.priorHeals as PublisherPriorHeal[],
    reviewer: p.reviewer,
  };
}

/** Pull the new locator out of the heal's last accepted iteration, when present. */
function newLocatorFrom(heal: HealResult): string | undefined {
  const accepted = [...heal.iterations].reverse().find((it) => it.greened);
  return accepted?.candidate;
}
