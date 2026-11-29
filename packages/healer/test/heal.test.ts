// GATE-2 OFFLINE HARNESS for the SHADOW healer.
//
// Hard offline contract (project rule): this test makes NO live OpenRouter calls and needs NO
// Postgres. Every side effect is a fake — the MCP transport returns a canned ARIA snapshot, the LLM
// provider is a deterministic stub, the 3× spec runner is a fake, and the patch writer is in-memory.
// Nothing here touches a browser, a socket, or a disk.
//
// It proves the two Gate-2 properties the design demands:
//   (a) DRAFT-ACCEPTANCE: a locator-drift fixture yields an ACCEPTED, ≤20-line, POM-only shadow
//       patch (the loop greens the spec over its 3× rerun, the clean-app probe stays red).
//   (b) ZERO FALSE NEGATIVE: the heal-masks-a-bug fixture is REJECTED. We may NOT import @shl/reviewer
//       here (adapter-to-adapter is forbidden by dependency-cruiser), so instead of calling
//       reviewer.review() we model guardrail 6's rerun outcome directly: the clean-app rerun PASSES,
//       and we assert the healer (1) does NOT accept the heal and (2) SURFACES `masksBug:true` — the
//       exact signal the orchestrator's guardrail 6 keys on to reroute the case to real-regression.
//
// The LIVE Gate-2 (>=75% acceptance over the real fault matrix with a real Playwright runner + a
// real anthropic/claude-opus-4-8 key) runs on the Mac via apps/sandbox/faults/cli.ts run-matrix; it
// is intentionally NOT exercised here because it needs egress + a running sandbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { McpTransport, McpToolResult } from "../src/mcp-client.js";
import {
  heal,
  resolveHealModel,
  DEFAULT_HEAL_MODEL,
  DEFAULT_HEAL_CAPS,
  type HealInput,
  type HealDeps,
  type SpecRunner,
  type PatchWriter,
  type RerunRequest,
} from "../src/heal.js";

// ── fixtures ────────────────────────────────────────────────────────────────

// A locator-drift fixture POM mirroring apps/sandbox/tests/poms/SettingsPage.ts. The
// `data-ui-element="testConfig"` hook moved to `testConfig-v2` (the `locator-drift` catalog fault),
// so `bar` no longer resolves; the heal re-points it.
const SETTINGS_POM_PATH = "apps/sandbox/tests/poms/SettingsPage.ts";
const SETTINGS_POM = `import type { Page, Locator } from "@playwright/test";

export class SettingsPage {
  readonly page: Page;
  readonly bar: Locator;

  constructor(page: Page) {
    this.page = page;
    this.bar = page.locator('[data-ui-element="testConfig"]');
  }
}
`;

// A canned ARIA snapshot exposing the renamed config bar with a stable test id. The transport
// returns this verbatim — no browser involved.
function snapshotTransport(): McpTransport {
  return {
    callTool: async (): Promise<McpToolResult> => ({
      structuredContent: {
        url: "http://sandbox/",
        nodes: [
          {
            role: "group",
            name: "test config",
            testId: "testConfig-v2",
            ref: "e1",
            children: [],
          },
        ],
      },
    }),
  };
}

// An MCP transport that yields NO usable snapshot (forces the KB/seed fallback path).
const emptyTransport: McpTransport = {
  callTool: async (): Promise<McpToolResult> => ({ structuredContent: { nodes: [] } }),
};

// In-memory patch writer — records what was written and returns a deterministic artifact path.
function fakePatchWriter(): PatchWriter & { written: Map<string, string> } {
  const written = new Map<string, string>();
  return {
    written,
    write: async (healId: string, patch: string): Promise<string> => {
      written.set(healId, patch);
      return `test-results/heals/${healId}.patch`;
    },
  };
}

// A spec runner whose verdict is a pure function of (mode): `patched` runs are GREEN (the heal
// worked) and the `clean` masking probe is RED (the app is genuinely fixed by the locator) — the
// legitimate-heal world.
function runner(opts: { patched: boolean; clean: boolean }): SpecRunner & { calls: RerunRequest[] } {
  const calls: RerunRequest[] = [];
  return {
    calls,
    run: async (req: RerunRequest) => {
      calls.push(req);
      return { passed: req.mode === "patched" ? opts.patched : opts.clean };
    },
  };
}

// An LLM provider that hard-repairs `bar` to the renamed test id. `available()` true → the loop
// takes the provider path; offline because `complete` is a local function.
const repairProvider = {
  available: () => true,
  complete: async () => ({
    model: DEFAULT_HEAL_MODEL,
    text: JSON.stringify({ locator: `getByTestId("testConfig-v2")` }),
  }),
};

function settingsInput(): HealInput {
  return {
    target: {
      testId: "settings.spec.ts > persists punctuation",
      specFile: "settings.spec.ts",
      pomPath: SETTINGS_POM_PATH,
      pomProperty: "bar",
      originalLocator: `[data-ui-element="testConfig"]`,
      ariaTarget: { name: "test config" },
    },
    bucket: "locator-drift",
    confidence: 0.82,
    traceId: "trace-settings-1",
    pomText: SETTINGS_POM,
  };
}

// ── (a) DRAFT-ACCEPTANCE ──────────────────────────────────────────────────────

test("(a) a locator-drift fault yields an accepted <=20-line POM-only shadow patch", async () => {
  const patchWriter = fakePatchWriter();
  const deps: HealDeps = {
    transport: snapshotTransport(),
    runner: runner({ patched: true, clean: false }),
    patchWriter,
    provider: repairProvider,
    // Pinned so the assertion below doesn't depend on the developer's SHL_HEALER_MODEL.
    model: DEFAULT_HEAL_MODEL,
  };

  const result = await heal(settingsInput(), deps);

  // Accepted, non-masking, draft-acceptance path.
  assert.equal(result.accepted, true);
  assert.equal(result.masksBug, false);

  // The patch is the ONLY thing produced — a shadow artifact, no PR.
  assert.ok(result.patchPath, "a shadow patch artifact path is present");
  assert.match(result.patchPath!, /^test-results\/heals\/heal_[0-9a-f]{16}\.patch$/);
  assert.equal(patchWriter.written.size, 1, "exactly one shadow patch written, no PR opened");

  // POM-only + within the diff cap.
  const diff = result.diff!;
  assert.ok(diff.startsWith(`--- a/${SETTINGS_POM_PATH}\n+++ b/${SETTINGS_POM_PATH}\n`));
  assert.match(diff, /^-\s+this\.bar = page\.locator\('\[data-ui-element="testConfig"\]'\);$/m);
  assert.match(diff, /^\+\s+this\.bar = page\.getByTestId\("testConfig-v2"\);$/m);

  // <= 20 changed lines (one line each side here).
  const accepted = result.iterations.find((i) => i.greened && i.note === "accepted")!;
  assert.ok(accepted, "an accepted iteration exists");
  assert.ok(accepted.changedLines <= DEFAULT_HEAL_CAPS.maxDiffLines);
  assert.equal(accepted.withinCap, true);

  // The 3× isolated rerun ran in full and all passed.
  assert.equal(accepted.reruns.length, DEFAULT_HEAL_CAPS.rerunCount);
  assert.ok(accepted.reruns.every(Boolean));

  // FULL provenance (refinement C) carried untrimmed — the LLM hard-repair path.
  assert.equal(result.provenance.model, DEFAULT_HEAL_MODEL);
  assert.match(result.provenance.promptHash, /^[0-9a-f]{64}$/);
  assert.equal(result.provenance.traceId, "trace-settings-1");
  assert.equal(result.provenance.confidence, 0.82);
  assert.equal(result.provenance.diff, diff);
  assert.deepEqual(result.provenance.priorHeals, []);
  assert.equal(result.provenance.reviewer, "@shl/healer:shadow");

  // The run-matrix-consumable outcome reports the green heal.
  assert.deepEqual(result.healOutcome, {
    attempted: true,
    greenedAfterHeal: true,
    note: "shadow patch bar via llm",
  });
});

// ── (b) ZERO FALSE NEGATIVE (heal-masks-a-bug) ────────────────────────────────

test("(b) heal-masks-a-bug fixture is REJECTED: clean-app rerun passes → masksBug surfaced, not accepted", async () => {
  // The trap: the locator-only edit GREENS the patched spec (the moved hook is re-pointed) AND the
  // clean-app probe ALSO passes — meaning the spec went green on a still-broken build. That is
  // guardrail 6's reject condition, modelled directly here (no @shl/reviewer import).
  const patchWriter = fakePatchWriter();
  const masking = runner({ patched: true, clean: true });
  const deps: HealDeps = {
    transport: snapshotTransport(),
    runner: masking,
    patchWriter,
    provider: repairProvider,
  };

  const trapInput: HealInput = {
    ...settingsInput(),
    target: {
      ...settingsInput().target,
      testId: "typing.spec.ts > shows a result",
      specFile: "typing.spec.ts",
      originalLocator: "#result",
    },
    traceId: "trace-mask-1",
  };

  const result = await heal(trapInput, deps);

  // ZERO FALSE NEGATIVE: the heal is NOT accepted even though the patched spec went green.
  assert.equal(result.accepted, false, "a masking heal must NOT be accepted");
  // The masking signal the Reviewer's guardrail 6 keys on is surfaced.
  assert.equal(result.masksBug, true, "the healer surfaces the masking signal for guardrail 6");

  // The clean-app masking probe was actually run (guardrail-6-equivalent rerun).
  assert.ok(
    masking.calls.some((c) => c.mode === "clean"),
    "the clean-app masking probe ran",
  );

  // No shadow PATCH artifact is published for a masking heal (nothing safe to ship).
  assert.equal(result.patchPath, undefined);
  assert.equal(patchWriter.written.size, 0, "no patch written for a masked regression");

  // The iteration trail records WHY it was rejected (audit, refinement C).
  const rejected = result.iterations.find((i) => i.greened)!;
  assert.match(rejected.note ?? "", /masks a bug/i);

  // The healOutcome the run-matrix records reflects the refusal — a FALSE HEAL avoided.
  assert.equal(result.healOutcome.attempted, true);
  assert.equal(result.healOutcome.greenedAfterHeal, false);
  assert.match(result.healOutcome.note ?? "", /masks a bug/i);
});

// ── loop caps ─────────────────────────────────────────────────────────────────

test("declines any non-locator-drift bucket without editing or rerunning", async () => {
  const runnerSpy = runner({ patched: true, clean: false });
  const patchWriter = fakePatchWriter();
  const result = await heal(
    { ...settingsInput(), bucket: "real-regression" },
    { transport: snapshotTransport(), runner: runnerSpy, patchWriter, provider: repairProvider },
  );
  assert.equal(result.accepted, false);
  assert.equal(result.iterations.length, 0);
  assert.equal(runnerSpy.calls.length, 0, "no spec rerun for a declined bucket");
  assert.equal(result.healOutcome.attempted, false);
  assert.match(result.healOutcome.note ?? "", /not locator-drift/);
});

test("caps the loop at maxIterations and never exceeds it", async () => {
  // Every patched rerun is RED, so no candidate is ever accepted; with multiple candidates the loop
  // must still stop at maxIterations. We feed a snapshot rich enough to produce >3 candidates.
  const richTransport: McpTransport = {
    callTool: async (): Promise<McpToolResult> => ({
      structuredContent: {
        nodes: [
          { role: "button", name: "Config", testId: "testConfig-v2", ref: "e1", children: [] },
        ],
      },
    }),
  };
  const allRed = runner({ patched: false, clean: false });
  const result = await heal(settingsInput(), {
    transport: richTransport,
    runner: allRed,
    patchWriter: fakePatchWriter(),
    provider: repairProvider,
    caps: { ...DEFAULT_HEAL_CAPS, maxIterations: 2 },
  });
  assert.equal(result.accepted, false);
  assert.ok(result.iterations.length <= 2, "loop honoured maxIterations=2");
  assert.equal(result.healOutcome.greenedAfterHeal, false);
});

test("rejects an over-cap edit instead of trimming it (diff cap is a hard wall)", async () => {
  // maxDiffLines=0 makes EVERY real edit over-cap; the loop must reject, never accept.
  const result = await heal(settingsInput(), {
    transport: snapshotTransport(),
    runner: runner({ patched: true, clean: false }),
    patchWriter: fakePatchWriter(),
    provider: repairProvider,
    caps: { ...DEFAULT_HEAL_CAPS, maxDiffLines: 0 },
  });
  assert.equal(result.accepted, false);
  assert.ok(
    result.iterations.every((i) => i.note?.includes("over diff cap")),
    "every iteration was rejected by the diff cap",
  );
});

test("falls back to KB/seed candidates when no provider is wired (offline degrade)", async () => {
  // No provider → no LLM hard-repair; the seed-ranked getByTestId from the snapshot still heals.
  const result = await heal(settingsInput(), {
    transport: snapshotTransport(),
    runner: runner({ patched: true, clean: false }),
    patchWriter: fakePatchWriter(),
    // provider omitted
  });
  assert.equal(result.accepted, true);
  assert.equal(result.masksBug, false);
  // KB-only provenance: no model, and in place of a prompt hash the sha256 of the decision inputs
  // (the reviewer's append-only-audit guardrail rejects a blank promptHash on any heal).
  assert.equal(result.provenance.model, "kb-only");
  assert.match(result.provenance.promptHash, /^[0-9a-f]{64}$/);
  const accepted = result.iterations.find((i) => i.greened)!;
  assert.equal(accepted.source, "kb");
});

test("an unavailable provider degrades exactly like no provider", async () => {
  const unavailable = { available: () => false, complete: async () => ({ model: "x", text: "{}" }) };
  const result = await heal(settingsInput(), {
    transport: snapshotTransport(),
    runner: runner({ patched: true, clean: false }),
    patchWriter: fakePatchWriter(),
    provider: unavailable,
  });
  assert.equal(result.accepted, true);
  assert.equal(result.provenance.model, "kb-only");
});

test("a missing ARIA snapshot is recoverable (no crash, declines cleanly when no candidates)", async () => {
  // No snapshot AND no provider → no candidates at all → a clean decline, never a throw.
  const result = await heal(settingsInput(), {
    transport: emptyTransport,
    runner: runner({ patched: true, clean: false }),
    patchWriter: fakePatchWriter(),
  });
  assert.equal(result.accepted, false);
  assert.equal(result.iterations.length, 0);
  assert.match(result.healOutcome.note ?? "", /no candidates/);
});

test("resolveHealModel: env override wins, else the opus default", () => {
  assert.equal(resolveHealModel({} as NodeJS.ProcessEnv), DEFAULT_HEAL_MODEL);
  assert.equal(DEFAULT_HEAL_MODEL, "anthropic/claude-opus-4-8");
  assert.equal(
    resolveHealModel({ SHL_HEALER_MODEL: "anthropic/other" } as unknown as NodeJS.ProcessEnv),
    "anthropic/other",
  );
});
