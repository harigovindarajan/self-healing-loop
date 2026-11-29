/**
 * heal — the SHADOW healer (Healer part 3).
 *
 * `heal(input, deps)` proposes a locator-drift fix in SHADOW MODE ONLY: it writes the chosen patch
 * as an artifact and opens NO pull request. Opening a PR is the Publisher's job; the Healer's job is
 * to PRODUCE an auditable, capped, POM-only patch and a `healOutcome` the run-matrix hook can record.
 *
 * The loop caps are enforced HERE, not delegated to the caller (mirrors pom-editor.ts owning its
 * POM-only guard):
 *   1. iterations   — at most {@link HealCaps.maxIterations} (default 3) attempts per failure.
 *   2. diff size    — at most MAX_DIFF_LINES (20) changed lines; pom-editor returns `withinCap`,
 *                     and an over-cap edit is REJECTED, never trimmed.
 *   3. POM-only     — every edit goes through pom-editor's `applyLocatorEdit`, which throws on any
 *                     spec / product / non-poms path. The Healer never writes outside poms/support.
 *   4. 3× rerun     — each iteration's candidate is re-run {@link HealCaps.rerunCount} times (default
 *                     3) in ISOLATION via the injected runner; a heal is only "green" when ALL pass.
 *
 * Hard-repair model: `anthropic/claude-opus-4-8`, resolved through the llm.ts seam
 * ({@link resolveHealModel}, env `SHL_HEALER_MODEL`), and called through the INJECTED
 * `OpenRouterProvider` on `deps.provider` — so offline tests pass a fake provider and nothing here
 * touches the network. The provider is OPTIONAL: with no provider (or an unavailable one) the loop
 * falls back to KB-ranked seed candidates alone, exactly as the classifier degrades to its heuristic.
 *
 * Masking signal (Gate-2, refinement C): a locator-only heal is dangerous when it greens a build
 * that is actually broken (the `heal-masks-a-bug` trap). The Healer cannot import @shl/reviewer
 * (adapter-to-adapter is forbidden), so it does NOT run guardrail 6 itself. Instead it re-runs the
 * patched spec against the CLEAN/reverted app via the injected runner's `clean` mode and SURFACES the
 * outcome as `masksBug` on the result, so the orchestrator's Reviewer (guardrail 6) can reject it.
 * A heal whose clean-app rerun PASSES is marked `masksBug:true` and is NOT accepted.
 *
 * Boundary: this module imports @shl/core and @shl/classifier (the LLM provider seam) ONLY — never
 * @shl/reviewer or any other adapter. Everything side-effecting (MCP transport, spec runner, patch
 * writer, KB) is injected, so the whole loop is offline-testable with fakes.
 */
import { createHash } from "node:crypto";
import type { Bucket, LlmProvider, LlmRequest, LlmResponse } from "@shl/core";
import {
  McpClient,
  type McpTransport,
  type AriaNode,
} from "./mcp-client.js";
import {
  rankStrategies,
  type StrategyKbDeps,
  type CandidateLocator,
} from "./strategies.js";
import {
  applyLocatorEdit,
  applyTemplateRemap,
  applyTemplateRewrite,
  inMemoryProject,
  PomEditError,
  MAX_DIFF_LINES,
  type PomEditResult,
  type EditableLayer,
} from "./pom-editor.js";
import {
  domCandidates,
  textCandidates,
  anchoredCandidates,
  literalValues,
  parseHookSelector,
  type DomCandidate,
  type DomSnapshotDeps,
} from "./dom-similarity.js";

/** The hook value a `locator('<hook>')` candidate targets, for a template remap; undefined otherwise. */
function candidateHookValue(expression: string): string | undefined {
  const m = /^locator\((['"`])(.*)\1\)$/.exec(expression.trim());
  return m ? parseHookSelector(m[2]!.replace(/\\(['"`])/g, "$1"))?.value : undefined;
}

/** Where a candidate came from: the LLM hard repair, the live-DOM hook similarity, or the KB/ARIA ranking. */
export type CandidateSource = "llm" | "dom" | "kb";

// The completion seam (`LlmProvider` + its request/response) lives in @shl/core, so a concrete
// backend in @shl/providers (opencode) can implement it and the orchestrator can
// wire it in with zero coupling here. `available()` false → KB-only fallback.

/** The bucket the Healer acts on. Anything else is declined — the Healer only heals locator drift. */
const HEALABLE_BUCKET: Bucket = "locator-drift";

/** Hard-repair model, resolved through the llm.ts seam (env override → this default). */
export const DEFAULT_HEAL_MODEL = "anthropic/claude-opus-4-8" as const;

/**
 * Resolve the hard-repair model id, mirroring @shl/classifier's `resolveModels` seam: an env
 * override wins, else {@link DEFAULT_HEAL_MODEL}. Passing values (env), never mutating a module
 * constant, is how the model is calibrated (refinement A).
 */
export function resolveHealModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.SHL_HEALER_MODEL ?? DEFAULT_HEAL_MODEL;
}

/** Loop caps — all injected config (refinement A), never hidden module constants. */
export interface HealCaps {
  /** Max heal iterations per failure. Default 3. */
  maxIterations: number;
  /** Re-runs per iteration; a candidate is "green" only when ALL pass. Default 3. */
  rerunCount: number;
  /** Max changed lines a heal may produce. Default MAX_DIFF_LINES (20). */
  maxDiffLines: number;
}

/** Production defaults for the caps (≤3 iterations, 3× rerun, ≤20-line diff). */
export const DEFAULT_HEAL_CAPS: HealCaps = {
  maxIterations: 3,
  rerunCount: 3,
  maxDiffLines: MAX_DIFF_LINES,
};

/**
 * One isolated spec run requested by the heal loop. `mode` distinguishes the two reruns a heal needs:
 *   - "patched": run the spec WITH the proposed patch applied (the heal works iff this goes green).
 *   - "clean"  : run the spec with the patch applied against the CLEAN/reverted app (the masking
 *                probe — if THIS goes green on a still-broken build, the heal masked a regression).
 */
export interface RerunRequest {
  testId: string;
  specFile: string;
  /** The unified diff / patch to apply before running. */
  diff: string;
  mode: "patched" | "clean";
  /** 0-based attempt index within the iteration (for the 3× rerun). */
  attempt: number;
}

export interface RerunResult {
  passed: boolean;
}

/** Injected, fakeable isolated-spec runner. Production drives Playwright; tests pass a fake. */
export interface SpecRunner {
  run(req: RerunRequest): Promise<RerunResult>;
}

/** Injected, fakeable patch-artifact writer. Returns the path the shadow patch was written to. */
export interface PatchWriter {
  /** Persist the patch text for `healId` and return its artifact path. Opens NO PR. */
  write(healId: string, patch: string): Promise<string>;
}

/** What the heal targets — the POM property whose locator drifted. */
export interface HealTarget {
  /** Test id the heal addresses (`${specFile} > ${title}`). */
  testId: string;
  /** Spec basename, e.g. "settings.spec.ts". */
  specFile: string;
  /** Path of the POM to edit (must live under poms/ or support/ — pom-editor enforces this). */
  pomPath: string;
  /** The class-property whose locator assignment we replace (e.g. "bar", "words"). */
  pomProperty: string;
  /** The original locator that failed (for provenance and the masking probe). */
  originalLocator: string;
  /** Optional ARIA target hint to narrow the snapshot search (role/name). */
  ariaTarget?: { role?: string; name?: string };
  /**
   * Set when the locator is built by a parameterised selector template in method `pomProperty`
   * (e.g. `[data-nav-item="${item}"]`), with `from` the placeholder value that drifted. A candidate
   * then becomes a remap of that one value (pom-editor applyTemplateRemap), not a locator swap.
   */
  template?: { from: string };
}

/** Everything the heal loop reads about the failure under repair. */
export interface HealInput {
  target: HealTarget;
  /** The failure's classified bucket — the Healer only acts on `locator-drift`. */
  bucket: Bucket;
  /** Classifier confidence that gated this heal (carried into provenance). */
  confidence: number;
  /** Trace reference for the originating failure (carried into provenance). */
  traceId: string;
  /** The current POM source text, edited in-memory (offline — never read from disk here). */
  pomText: string;
}

/** Injected dependencies — ALL side effects arrive here so the loop is pure + offline-testable. */
export interface HealDeps {
  /** MCP transport for ARIA snapshots (a fake returns a canned tree in tests). */
  transport: McpTransport;
  /** Isolated 3× spec runner + the clean-app masking probe. */
  runner: SpecRunner;
  /** Writes the shadow patch artifact (opens NO PR). */
  patchWriter: PatchWriter;
  /** Hard-repair LLM provider (the injected OpenRouterProvider). Optional → KB-only fallback. */
  provider?: LlmProvider;
  /** Injected KB accessor for candidate ranking; degrades to seed-only when absent. */
  kb?: StrategyKbDeps;
  /**
   * Injected live-DOM snapshot for hook-rename candidates (dom-similarity.ts). Optional: without it
   * the loop proposes ARIA/KB and LLM candidates only.
   */
  dom?: DomSnapshotDeps;
  /** Loop caps; defaults to DEFAULT_HEAL_CAPS. */
  caps?: HealCaps;
  /** Hard-repair model id; defaults to resolveHealModel(). */
  model?: string;
  /** Reviewer/pipeline id stamped into provenance.reviewer. Defaults to "@shl/healer:shadow". */
  reviewer?: string;
  /**
   * Editable POM-layer override for pom-editor's POM-only guard. Defaults to the sandbox
   * `tests/{poms,support}/`; a host whose POMs live elsewhere (e.g. `src/pages/`) injects its roots.
   */
  editableLayer?: EditableLayer;
}

/**
 * FULL provenance carried end-to-end (refinement C — NO YAGNI). Mirrors the reviewer's
 * `HealProvenance` shape STRUCTURALLY (the reviewer is an adapter we may not import), so the
 * orchestrator can pass a `HealResult.provenance` straight into a `GuardrailContext` and on into the
 * persisted heals row + draft-PR artifact, untrimmed.
 */
export interface HealProvenance {
  /** Hard-repair model id, or "kb-only" when no LLM repair was used. */
  model: string;
  /** sha256 of the system+user repair prompt; "" on the KB-only path. */
  promptHash: string;
  /** Secondary/cross model id — reserved for a future cross-model repair check. */
  crossModel?: string;
  /** Trace reference for the originating failure. */
  traceId: string;
  /** Classifier confidence that gated this heal. */
  confidence: number;
  /** The accepted unified diff (or the last attempted one when no heal was accepted). */
  diff: string;
  /** Prior heals for this test at decision time (empty in shadow mode unless injected upstream). */
  priorHeals: unknown[];
  /** The reviewer/pipeline id that produced this heal. */
  reviewer: string;
}

/**
 * Per-iteration audit record — every attempt the loop made, kept whether it succeeded or not so the
 * draft-PR artifact and the run-matrix can show the full search, not just the winner.
 */
export interface HealIteration {
  iteration: number;
  /** The candidate locator expression tried this iteration. */
  candidate: string;
  /** Whether the candidate came from the LLM hard-repair, the live-DOM similarity or the KB ranking. */
  source: CandidateSource;
  /** Changed-line count of the edit (cap is measured against this). */
  changedLines: number;
  /** True when the edit was within the diff cap. */
  withinCap: boolean;
  /** Per-attempt patched-spec rerun results (length == rerunCount when run). */
  reruns: boolean[];
  /** True when ALL patched reruns passed. */
  greened: boolean;
  /** Reason the iteration ended without acceptance, when applicable. */
  note?: string;
}

/**
 * The healOutcome the run-matrix hook consumes — structurally the run-matrix `HealOutcome` (we don't
 * import apps/sandbox here; the shape is mirrored so the hook can store it directly).
 */
export interface HealOutcome {
  attempted: boolean;
  greenedAfterHeal?: boolean;
  note?: string;
}

export interface HealResult {
  /** Stable id derived from the target + chosen patch (also the artifact basename). */
  healId: string;
  /** True only when a within-cap, POM-only, 3×-green, non-masking patch was accepted. */
  accepted: boolean;
  /** Path the shadow patch artifact was written to. Present whenever a patch was produced. */
  patchPath?: string;
  /** The accepted (or last-attempted) unified diff. */
  diff?: string;
  /** Full provenance (refinement C) — passed UNTRIMMED downstream. */
  provenance: HealProvenance;
  /** The per-iteration audit trail, in order. */
  iterations: HealIteration[];
  /**
   * The masking signal for the Reviewer's guardrail 6. True when a locator-only heal greened the
   * spec against the CLEAN/reverted app — i.e. it masked a real regression. An accepted heal is
   * NEVER `masksBug:true`; surfacing it lets the orchestrator's guardrail 6 reject the case.
   */
  masksBug: boolean;
  /** The run-matrix-consumable outcome. */
  healOutcome: HealOutcome;
}

/** Build a stable heal id from the target + chosen patch text. */
function makeHealId(target: HealTarget, patch: string): string {
  const h = createHash("sha256")
    .update(`${target.testId} ${target.pomProperty} ${patch}`)
    .digest("hex");
  return `heal_${h.slice(0, 16)}`;
}

/**
 * Ask the hard-repair model for a single replacement locator expression for the drifted property,
 * given the ranked KB candidates as context. Returns the chosen expression + the prompt hash, or
 * `undefined` when no provider is available / the reply is unusable (→ KB-only fallback).
 *
 * The provider is the INJECTED OpenRouterProvider; in tests it's a fake, so this never hits the wire.
 * The model is resolved through the llm.ts seam (resolveHealModel) — passed in via deps.model.
 */
async function hardRepair(
  provider: LlmProvider,
  model: string,
  target: HealTarget,
  candidates: CandidateLocator[],
  dom: DomCandidate[] = [],
): Promise<{ expression: string; promptHash: string } | undefined> {
  if (!provider.available()) return undefined;

  const system = [
    "You repair a single drifted Playwright locator in a Page Object.",
    "Return ONLY a JSON object, no prose, no markdown fences:",
    '{"locator": "<a single receiver-less Playwright locator call, e.g. getByTestId(\\"x\\")>"}',
    "Prefer role/label/text/testId over CSS/XPath. Change ONLY the locator — never assertions.",
  ].join("\n");
  const user = [
    `property: ${target.pomProperty}`,
    `originalLocator: ${target.originalLocator}`,
    `testId: ${target.testId}`,
    "rankedCandidates (best first):",
    ...candidates.slice(0, 8).map((c, i) => `  ${i + 1}. [${c.kind}] ${c.expression}`),
    ...(dom.length
      ? [
          "liveDomHooks (elements on the page now whose hook resembles the broken one; similarity, match count):",
          ...dom.map((d) => `  - ${d.expression}  (${d.score.toFixed(2)}, ${d.matches} match${d.matches === 1 ? "" : "es"})`),
        ]
      : []),
  ].join("\n");
  const promptHash = createHash("sha256").update(system + "\n" + user).digest("hex");

  try {
    const res = await provider.complete({ system, user, model });
    const expr = parseRepair(res.text);
    if (expr) return { expression: expr, promptHash };
  } catch {
    // Any transport/parse failure → fall back to the KB candidates. Never crash the loop.
  }
  return undefined;
}

/** Pull a `{ "locator": "..." }` expression out of a model reply; undefined if unusable. */
function parseRepair(raw: string): string | undefined {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) return undefined;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as { locator?: unknown };
    return typeof obj.locator === "string" && obj.locator.trim() ? obj.locator.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the ordered list of candidate expressions to try: the best live-DOM hook rename (when there
 * is one), the LLM hard-repair (when it produced one), the other DOM candidates, then the KB-ranked
 * seed candidates. De-duplicated so an iteration never
 * repeats an identical edit, and capped to the iteration budget by the caller.
 */
function orderCandidates(
  llm: { expression: string } | undefined,
  ranked: CandidateLocator[],
  dom: DomCandidate[] = [],
): Array<{ expression: string; source: CandidateSource; dom?: DomCandidate }> {
  const out: Array<{ expression: string; source: CandidateSource; dom?: DomCandidate }> = [];
  const seen = new Set<string>();
  const push = (expression: string, source: CandidateSource, d?: DomCandidate): void => {
    if (seen.has(expression)) return;
    seen.add(expression);
    out.push({ expression, source, ...(d ? { dom: d } : {}) });
  };
  // A live-DOM hook rename is direct evidence (the element exists under the near-identical hook), so
  // the best one leads; the LLM pick follows, then the rest of the DOM ranking, then the ARIA/KB ranking.
  if (dom[0]) push(dom[0].expression, "dom", dom[0]);
  if (llm) push(llm.expression, "llm");
  for (const d of dom) push(d.expression, "dom", d);
  for (const c of ranked) push(c.expression, "kb");
  return out;
}

/** Run the patched spec `rerunCount` times in isolation; green iff EVERY attempt passes. */
async function rerunPatched(
  runner: SpecRunner,
  target: HealTarget,
  diff: string,
  rerunCount: number,
): Promise<boolean[]> {
  const results: boolean[] = [];
  for (let attempt = 0; attempt < rerunCount; attempt++) {
    const { passed } = await runner.run({
      testId: target.testId,
      specFile: target.specFile,
      diff,
      mode: "patched",
      attempt,
    });
    results.push(passed);
    if (!passed) break; // a single red already fails the iteration; no need to burn the rest.
  }
  return results;
}

/**
 * The masking probe (surfaced for the Reviewer's guardrail 6). Re-run the patched spec ONCE against
 * the CLEAN/reverted app: if it PASSES, the locator-only heal greened a still-broken build → it
 * masked a real regression. We surface that as `masksBug:true`; the Healer does NOT reroute itself
 * (that is the Reviewer's call), it only refuses to ACCEPT a masking heal.
 */
async function probeMasking(
  runner: SpecRunner,
  target: HealTarget,
  diff: string,
): Promise<boolean> {
  const { passed } = await runner.run({
    testId: target.testId,
    specFile: target.specFile,
    diff,
    mode: "clean",
    attempt: 0,
  });
  return passed;
}

/**
 * SHADOW heal. Runs the capped loop and returns a {@link HealResult} with the shadow patch artifact
 * path + full provenance + healOutcome. Opens NO PR.
 */
export async function heal(input: HealInput, deps: HealDeps): Promise<HealResult> {
  const caps = deps.caps ?? DEFAULT_HEAL_CAPS;
  const model = deps.model ?? resolveHealModel();
  const reviewer = deps.reviewer ?? "@shl/healer:shadow";

  const baseProvenance = (
    extra: Partial<HealProvenance> = {},
  ): HealProvenance => ({
    model: "kb-only",
    promptHash: "",
    traceId: input.traceId,
    confidence: input.confidence,
    diff: "",
    priorHeals: [],
    reviewer,
    ...extra,
  });

  // Guard: the Healer only heals locator drift. Anything else is DECLINED, never patched.
  if (input.bucket !== HEALABLE_BUCKET) {
    return {
      healId: makeHealId(input.target, ""),
      accepted: false,
      provenance: baseProvenance(),
      iterations: [],
      masksBug: false,
      healOutcome: {
        attempted: false,
        note: `declined: bucket=${input.bucket} is not ${HEALABLE_BUCKET}`,
      },
    };
  }

  // 1. ARIA snapshot → narrowed candidate nodes (the search space, not yet ranked).
  const mcp = new McpClient(deps.transport);
  let nodes: AriaNode[] = [];
  try {
    nodes = await mcp.candidatesFor(input.target.ariaTarget ?? {});
  } catch {
    // A missing snapshot is a recoverable "no candidates" outcome, not a crash.
  }

  // 2. KB-ranked candidates (seed hierarchy + learned overlay; degrades to seed-only).
  const ranked = await rankStrategies(nodes, deps.kb);

  // 2b. Live-DOM hook renames of the broken selector (attribute/id/class hooks ARIA can't see).
  //     Hook renames first, then copy changes (getByText), then containers re-found by their label
  //     when the drift changed the selector's shape; all ranked by score.
  let dom: DomCandidate[] = [];
  if (deps.dom) {
    try {
      const broken = input.target.originalLocator;
      const elements = await deps.dom.elements();
      dom = [
        ...domCandidates(broken, elements, { knownValues: literalValues(input.pomText) }),
        ...textCandidates(broken, elements),
        ...anchoredCandidates(broken, elements, input.target.template ? { anchor: input.target.template.from } : {}),
      ].sort((a, b) => b.score - a.score);
    } catch {
      // A failed DOM snapshot is a recoverable "no DOM candidates", like a missing ARIA snapshot.
    }
  }

  // 3. Optional LLM hard repair, through the INJECTED provider + llm.ts model seam.
  const llmRepair = deps.provider
    ? await hardRepair(deps.provider, model, input.target, ranked, dom)
    : undefined;

  const ordered = orderCandidates(llmRepair, ranked, dom);

  const iterations: HealIteration[] = [];
  let accepted: PomEditResult | undefined;
  let acceptedSource: CandidateSource = "kb";
  let masksBug = false;

  // 4. Capped loop: at most `maxIterations` candidates, in order.
  const budget = Math.min(caps.maxIterations, ordered.length);
  for (let i = 0; i < budget; i++) {
    const { expression, source, dom: domPick } = ordered[i]!;
    const iterNo = i + 1;

    // 4a. POM-only, structural edit (pom-editor enforces poms/support + finds the property).
    let edit: PomEditResult;
    try {
      const project = inMemoryProject(input.target.pomPath, input.pomText);
      const editTarget = { filePath: input.target.pomPath, property: input.target.pomProperty };
      if (input.target.template && domPick?.anchor === input.target.template.from) {
        // The drift changed the selector's shape: rewrite the template around the same placeholder.
        edit = applyTemplateRewrite(project, editTarget, { from: domPick.anchor, selector: domPick.selector }, deps.editableLayer);
      } else if (input.target.template) {
        // A parameterised selector: the candidate's hook value becomes a remap of the drifted one.
        const to = candidateHookValue(expression);
        if (to === undefined) throw new PomEditError(`not a hook locator: ${expression}`, "TARGET_NOT_FOUND");
        edit = applyTemplateRemap(project, editTarget, { from: input.target.template.from, to }, deps.editableLayer);
      } else {
        edit = applyLocatorEdit(project, editTarget, { expression }, deps.editableLayer);
      }
    } catch (err) {
      const note =
        err instanceof PomEditError ? `pom-edit refused: ${err.code}` : "pom-edit failed";
      iterations.push({
        iteration: iterNo,
        candidate: expression,
        source,
        changedLines: 0,
        withinCap: false,
        reruns: [],
        greened: false,
        note,
      });
      continue;
    }

    // 4b. Diff cap: an over-cap edit is a runaway rewrite, not a heal — REJECT, never trim.
    if (edit.changedLines > caps.maxDiffLines || !edit.withinCap) {
      iterations.push({
        iteration: iterNo,
        candidate: expression,
        source,
        changedLines: edit.changedLines,
        withinCap: false,
        reruns: [],
        greened: false,
        note: `over diff cap (${edit.changedLines} > ${caps.maxDiffLines})`,
      });
      continue;
    }

    // 4c. 3× isolated rerun of the patched spec; green iff ALL pass.
    const reruns = await rerunPatched(deps.runner, input.target, edit.diff, caps.rerunCount);
    const greened = reruns.length === caps.rerunCount && reruns.every(Boolean);

    if (!greened) {
      iterations.push({
        iteration: iterNo,
        candidate: expression,
        source,
        changedLines: edit.changedLines,
        withinCap: true,
        reruns,
        greened: false,
        note: "patched rerun still red",
      });
      continue;
    }

    // 4d. Masking probe (Gate-2): a heal that greens the CLEAN/reverted app masked a regression.
    //     We do NOT accept it; we surface masksBug for the Reviewer's guardrail 6 to reject/reroute.
    const masked = await probeMasking(deps.runner, input.target, edit.diff);
    iterations.push({
      iteration: iterNo,
      candidate: expression,
      source,
      changedLines: edit.changedLines,
      withinCap: true,
      reruns,
      greened: true,
      note: masked ? "REJECTED: clean-app rerun passed → heal masks a bug" : "accepted",
    });

    if (masked) {
      masksBug = true;
      continue; // keep searching — but a masking candidate is never accepted.
    }

    accepted = edit;
    acceptedSource = source;
    break;
  }

  // 5. Build provenance + write the shadow patch artifact. The artifact + provenance.diff carry the
  //    ACCEPTED edit only — when nothing was accepted there is no patch to publish, so diff is "".
  const isLlm = acceptedSource === "llm" && accepted != null;
  // A non-LLM heal has no prompt, but its audit row still needs a hash of what decided it: the
  // method, the broken locator and the ordered candidate list it searched (same inputs → same hash).
  const decisionHash = (method: string): string =>
    createHash("sha256")
      .update([method, input.target.originalLocator, ...ordered.map((c) => `${c.source} ${c.expression}`)].join("\n"))
      .digest("hex");
  const nonLlmModel = acceptedSource === "dom" ? "dom-similarity" : "kb-only";
  const provenance = baseProvenance({
    model: isLlm && llmRepair ? model : accepted != null ? nonLlmModel : "kb-only",
    promptHash: isLlm && llmRepair ? llmRepair.promptHash : accepted != null ? decisionHash(nonLlmModel) : "",
    diff: accepted?.diff ?? "",
  });

  const healId = makeHealId(input.target, accepted?.diff ?? "");

  let patchPath: string | undefined;
  if (accepted) {
    patchPath = await deps.patchWriter.write(healId, accepted.diff);
  }

  const acceptedFinal = accepted != null && !masksBug;
  const healOutcome: HealOutcome = acceptedFinal
    ? {
        attempted: true,
        greenedAfterHeal: true,
        note: `shadow patch ${input.target.pomProperty} via ${acceptedSource}`,
      }
    : masksBug
      ? {
          attempted: true,
          greenedAfterHeal: false,
          note: "declined: heal masks a bug (clean-app rerun passed)",
        }
      : {
          attempted: iterations.length > 0,
          greenedAfterHeal: false,
          note: iterations.length
            ? `no within-cap green patch in ${iterations.length} iteration(s)`
            : "no candidates",
        };

  return {
    healId,
    accepted: acceptedFinal,
    patchPath,
    diff: accepted?.diff,
    provenance,
    iterations,
    masksBug,
    healOutcome,
  };
}
