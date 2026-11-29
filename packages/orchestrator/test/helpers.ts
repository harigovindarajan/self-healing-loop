/**
 * Shared, fully-offline test fakes for the orchestrator FSM.
 *
 * Every adapter is a hand-built fake satisfying the real public seam — no @shl/classifier LLM call,
 * no @shl/healer MCP/runner, no @shl/db Pool, no file write. The publisher is the ONE seam that
 * touches disk in production; the default fake here returns a synthetic artifact path WITHOUT
 * writing, so the happy-path test asserts the draft-PR artifact was produced with zero I/O. (One
 * test opts into the real `publish` against a temp dir to prove the artifact lands on disk.)
 */
import type { FailureBundle, Bucket } from "@shl/core";
import type { Stage2Classification } from "@shl/classifier";
import type { HealResult, HealIteration } from "@shl/healer";
import type { ReviewResult, GuardrailContext } from "@shl/reviewer";
import type { PublishResult } from "@shl/publisher";
import { route } from "@shl/router";
import {
  type OrchestratorDeps,
  type OrchestratorConfig,
  inMemoryPersistence,
  DEFAULT_TOKEN_BUDGET,
} from "../src/index.js";
import { DEFAULT_THRESHOLDS } from "@shl/classifier";
import { DEFAULT_ROUTER_THRESHOLDS } from "@shl/router";

/** A minimal, well-formed FailureBundle (locator-drift flavoured by default). */
export function makeBundle(over: Partial<FailureBundle> = {}): FailureBundle {
  return {
    failureId: "11111111-1111-1111-1111-111111111111",
    testId: "settings.spec.ts > toggles dark mode",
    specFile: "settings.spec.ts",
    title: "toggles dark mode",
    status: "failed",
    error: { message: 'locator.click: waiting for getByRole("button", { name: "theme" })' },
    failedLocator: 'getByRole("button", { name: "theme" })',
    retries: 0,
    consoleErrors: [],
    networkFailures: [],
    artifacts: { trace: "trace-7f3a" },
    createdAt: "2026-05-30T10:00:00.000Z",
    ...over,
  };
}

/** A Stage-2 classification (locator-drift, high confidence by default). */
export function makeClassification(over: Partial<Stage2Classification> = {}): Stage2Classification {
  return {
    bucket: "locator-drift" as Bucket,
    confidence: 0.92,
    evidence: { rule: "locator-drift:selector-timeout", hits: ["getByRole timeout"] },
    source: "heuristic",
    provenance: { model: "heuristic", promptHash: "" },
    ...over,
  };
}

/** A green, accepted, non-masking HealResult (the happy path). */
export function makeAcceptedHeal(over: Partial<HealResult> = {}): HealResult {
  const iteration: HealIteration = {
    iteration: 1,
    candidate: 'getByTestId("theme-toggle")',
    source: "kb",
    changedLines: 1,
    withinCap: true,
    reruns: [true, true, true],
    greened: true,
    note: "accepted",
  };
  return {
    healId: "heal_abc123def4567890",
    accepted: true,
    patchPath: "test-results/patches/heal_abc123def4567890.patch",
    diff: "--- a/poms/settings.page.ts\n+++ b/poms/settings.page.ts\n@@\n-old\n+new\n",
    provenance: {
      model: "anthropic/claude-opus-4-8",
      promptHash: "sha256:deadbeef",
      traceId: "trace-7f3a",
      confidence: 0.92,
      diff: "--- a/poms/settings.page.ts\n+++ b/poms/settings.page.ts\n@@\n-old\n+new\n",
      priorHeals: [],
      reviewer: "@shl/healer:shadow",
    },
    iterations: [iteration],
    masksBug: false,
    healOutcome: { attempted: true, greenedAfterHeal: true, note: "shadow patch target via kb" },
    ...over,
  };
}

/** An approved ReviewResult (every guardrail passed). */
export function makeApprovedReview(): ReviewResult {
  return {
    approved: true,
    results: [
      { id: "kill-switch", result: { ok: true } },
      { id: "append-only-audit", result: { ok: true } },
      { id: "heal-masks-a-bug", result: { ok: true } },
    ],
  };
}

/** A no-op publish result: returns a synthetic artifact path WITHOUT writing to disk. */
export function fakePublishResult(healId: string): PublishResult {
  return { path: `/tmp/shadow/test-results/pull-requests/${healId}.md`, pr: null };
}

/** Default orchestrator config: the canonical injected thresholds + the default token budget. */
export function makeConfig(over: Partial<OrchestratorConfig> = {}): OrchestratorConfig {
  return {
    thresholds: { classifier: DEFAULT_THRESHOLDS, router: DEFAULT_ROUTER_THRESHOLDS },
    tokenBudget: DEFAULT_TOKEN_BUDGET,
    ...over,
  };
}

/** Records of what each fake adapter was called with — so tests can assert the path NOT taken. */
export interface CallLog {
  classified: number;
  healed: number;
  reviewed: number;
  published: number;
}

/**
 * Build a complete, offline {@link OrchestratorDeps}. Each adapter has a sensible happy-path default;
 * a test overrides exactly the seam it is exercising. The router is the REAL pure `route` (it has no
 * I/O), so routing safety is tested against production behaviour, not a fake.
 */
export function makeDeps(opts: {
  classification?: Stage2Classification;
  heal?: HealResult;
  review?: ReviewResult;
  /** When true, `publish` is left undefined so the caller wires the real one (temp-dir write). */
  realPublish?: (...args: Parameters<OrchestratorDeps["publish"]>) => Promise<PublishResult>;
  killSwitch?: OrchestratorDeps["killSwitch"];
  log?: CallLog;
} = {}): OrchestratorDeps {
  const log = opts.log ?? { classified: 0, healed: 0, reviewed: 0, published: 0 };
  const persistence = inMemoryPersistence();

  return {
    async classify() {
      log.classified++;
      return opts.classification ?? makeClassification();
    },
    route, // the real pure router.
    async heal() {
      log.healed++;
      return opts.heal ?? makeAcceptedHeal();
    },
    async review(_ctx: GuardrailContext) {
      log.reviewed++;
      return opts.review ?? makeApprovedReview();
    },
    publish:
      opts.realPublish ??
      (async (payload) => {
        log.published++;
        return fakePublishResult(payload.healId);
      }),
    classifierDeps: {},
    healerDeps: {
      transport: { async callTool() { return { content: [] }; } },
      runner: { async run() { return { passed: true }; } },
      patchWriter: { async write(_id, _patch) { return "/tmp/shadow/patch"; } },
    },
    buildGuardrailContext({ classification, heal }): GuardrailContext {
      // The orchestrator (the package that sees both adapters) builds the reviewer's context from
      // the heal + classification. Here every capability is an inert injected stub; the tests that
      // exercise the reviewer override `review` directly, so these are never consulted.
      return {
        diff: {
          text: heal.provenance.diff,
          changedFiles: ["poms/settings.page.ts"],
          addedLines: ['this.target = getByTestId("theme-toggle");'],
          removedLines: ['this.target = getByRole("button", { name: "theme" });'],
        },
        target: {
          testId: "settings.spec.ts > toggles dark mode",
          specFile: "settings.spec.ts",
          originalLocator: 'getByRole("button", { name: "theme" })',
          newLocator: 'getByTestId("theme-toggle")',
          action: "click",
        },
        classification: {
          bucket: classification.bucket,
          confidence: classification.confidence,
          evidence: classification.evidence,
          source: classification.source,
          route: classification.route,
        },
        provenance: {
          ...heal.provenance,
          priorHeals: [],
        },
        loop: { async forTest() { return []; } },
        async rerunSpec() { return { passed: false }; },
        killSignal: { envDisabled: () => false, dbFlag: async () => false },
      };
    },
    publishOptions: { baseDir: "/tmp/shadow" },
    persistence,
    killSwitch: opts.killSwitch ?? { envDisabled: () => false, dbFlag: async () => false },
  };
}

/** Reach the in-memory persistence a `makeDeps` produced (for asserting persisted rows). */
export function persistenceOf(deps: OrchestratorDeps): ReturnType<typeof inMemoryPersistence> {
  return deps.persistence as ReturnType<typeof inMemoryPersistence>;
}
