# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A bespoke **self-healing test framework for Playwright/TypeScript**. It watches a Playwright suite
fail, classifies *why* (5 buckets), and for **locator-drift** failures auto-proposes a repair as a
**draft PR** — never auto-merged. The differentiator is a **compounding loop**: a Postgres knowledge
base + weekly Harvester so each heal makes the next cheaper (cost-per-heal trends down as failure
volume grows).

This repo is the **framework only** — it does not bundle an app under test. It runs *against* an
**external** Playwright suite (the reference one is `monkeytype-e2e`, a sibling repo testing live
monkeytype.com) by ingesting that suite's standard `results.json`. `scripts/` is the host that wires
the framework against such a suite; `packages/*` is the framework itself. See `README.md` for the
operator-facing quickstart.

## Commands

Node ≥24 (`.nvmrc` = 24), pnpm 10 (`packageManager` pin). Turborepo orchestrates tasks.

```bash
pnpm build                 # turbo run build (tsc per package); build gate runs boundary lint first
pnpm test                  # turbo run test (all packages)
pnpm lint:boundaries       # dependency-cruiser — the architecture-as-a-test (see below)
pnpm demo:compound         # offline: cost-per-heal collapsing after rule promotion (no DB, no network)
pnpm migrate               # @shl/db migrate — applies packages/db/migrations/*.sql against your DB URLs

# Single package / single file (packages use node:test + tsx; no build needed):
pnpm --filter @shl/classifier test                          # one package's suite
cd packages/classifier && node --import tsx --test test/gate1.test.ts          # one file
cd packages/classifier && node --import tsx --test --test-name-pattern "GATE 1" test/*.test.ts

# Drive the loop against an external suite's report:
pnpm exec tsx scripts/bridge-real-suite.ts /path/to/results.json   # classify a failure
pnpm exec tsx scripts/heal-real-suite.ts                           # full heal → review → draft PR
pnpm exec tsx scripts/shadow-classify.ts /path/to/results.json     # classify EVERY failure, act on none
pnpm exec tsx scripts/heal-bench.ts [--llm]                        # score attribution + heals on the suite's drift catalog
pnpm exec tsx scripts/harvest-corpus.ts                            # re-harvest the GATE 1 corpus from live failures
pnpm test:scripts                                                  # scripts/ tests (not part of turbo test)
```

## Architecture — the layering is enforced as a build test

The whole system is a monorepo (`packages/*`) with a strict dependency shape that
`.dependency-cruiser.cjs` enforces as a **failing build rule** (`turbo build` depends on it). Before
adding a cross-package import, know these two rules:

1. **`@shl/core` is an island** — the shared domain kernel (`Bucket`, `FailureBundle`, `Collector`).
   It imports *nothing* else in the workspace. If core needs another package's type, the type moves
   into core.
2. **No adapter → adapter** — the seven adapters (`collector`, `classifier`, `router`, `reviewer`,
   `healer`, `publisher`, `harvester`) may import `@shl/core` **only**, never each other. Only
   **`@shl/orchestrator`** is permitted to wire adapters together. This is what stops the Healer from
   ever reaching test/product code. (`scripts/` is also a wiring host, like the orchestrator; it is
   not under `packages/` so the boundary rules don't constrain it.)

**Runtime data flow** (one failure through the loop):
`Collector → Classifier → Router → (Healer | Quarantine | Ticket | Block) → Reviewer → Publisher (draft PR) → KB + Harvester`

**`@shl/orchestrator`** is a hand-rolled ~200-LoC FSM (`src/fsm.ts`, no LangGraph/CrewAI):
`INGESTED → CLASSIFYING → ROUTED → (HEALING|QUARANTINED|TICKETED|BLOCKED) → REVIEWING → PUBLISHING →
PERSISTED → DONE`, plus terminals `HUMAN_ESCALATED | SKIPPED | ABORTED_KILLED`. Three invariants are
checked on *every* transition: the **kill switch** (`PLAYWRIGHT_AGENTS_DISABLE` env or injected DB
flag) routes straight to `ABORTED_KILLED` before any model/DB/file write; a **per-attempt token
budget** (default 50000) is debited before CLASSIFYING/HEALING and escalates to a human if breached;
**full provenance** flows untrimmed through to both persisted rows. Only the `heal` lane enters
review/publish — a `real-regression` terminates at BLOCKED and never reaches the Healer.

### Package conventions

- Each `@shl/*` package's `exports` points **directly at `./src/index.ts`** (TypeScript source).
  Consumers and tests run via `tsx` with **no build step**; `tsc` build is only for type-checking /
  `dist`. Tests are `node --import tsx --test test/*.test.ts`.
- Imports use `.js` extensions on `.ts` files (NodeNext ESM): `import { x } from "./foo.js"`.
- `tsconfig.base.json` is `strict` + `noUncheckedIndexedAccess`.
- The root `package.json` declares the `@shl/*` packages `scripts/` imports as `workspace:*` devDeps,
  so the host scripts resolve the framework from the repo root.

### Classifier (two-stage)

Stage 1 (`heuristics.ts`) is pure-function bucketing; Stage 2 (`classify2.ts`) short-circuits on the
**heuristic floor (≥0.85)** and only consults the LLM below it. The LLM is a **local model**
(`@shl/providers` `local.ts`, any OpenAI-compatible server; LM Studio on `localhost:1234` by default,
model `SHL_CLASSIFIER_MODEL`). It can't read files, so `prompt.ts` pre-loads the failing spec + POM from
`SHL_SUITE_DIR`. `CLASSIFIER_SYSTEM_PROMPT` in `prompt.ts` is the authoritative spec for bucket
semantics. The healer's hard-repair uses **opencode** (`opencode.ts`, `SHL_HEALER_MODEL`). These roles are
fixed; there is no provider switch. Thresholds are injected (`DEFAULT_THRESHOLDS`): ≥0.85 auto-action · 0.6–0.85
suggest · <0.6 human. **GATE 1** (`test/gate1.test.ts`): precision ≥0.90 on locator-drift, no bucket
< 0.70, over ≥30 fixtures (enforced in `pnpm test`; mostly harvested, see below). Tests/demos are offline by default (fake agent); the live agent path needs `SHL_AGENT_ENABLED`.

### Reviewer guardrails (non-negotiable domain rules)

`packages/reviewer/src/guardrails/` — each has a red+green test. The hard "do NOT" list these encode:

- Always a **draft PR**, never a direct commit or auto-merge; always one human reviewer.
- The **Healer touches POM files only** — never product code, never test/spec code.
- **Never weaken an assertion** to make a test pass (assertion-strength linter via ts-morph AST blocks
  `toBe→toContain`, exact→regex, timeout inflation, removed `expect()`). This is the most damaging
  failure mode.
- ≤20-line diff cap · test-deletion ban · repeated-fix detector (>3 in 30d → ticket+block) ·
  heal-masks-a-bug detector · append-only immutable audit trail · kill switch (env flag, read at every FSM transition; the DB flag is an unwired hook, and the <30s propagation target is not yet implemented or tested).

### Database (`@shl/db`) — bring your own Postgres

Postgres 16, **append-only audit** by design: two roles via SQL migrations — a **loop role**
(non-owner, no UPDATE/DELETE on `heals`) and a privileged **harvester role** for promotions. The
append-only grant is the contract under test (`UPDATE heals` must throw). No Docker or DB provisioner
is shipped: supply your own Postgres, set `DATABASE_URL` / `SHL_LOOP_DATABASE_URL` /
`SHL_HARVESTER_DATABASE_URL` (+ passwords), and run `pnpm migrate`. Migrations are plain `.sql` in
`packages/db/migrations/`, applied in filename order by `src/migrate.ts`. The KB is only needed for the
live loop — all package tests and `demo:compound` are offline.

### External-suite host (`scripts/`)

The framework reaches *out* to consume an external Playwright suite's `results.json` without that
suite depending on it. `scripts/real-suite.ts` (`findFailure`/`toBundle`) turns a Playwright JSON
report into a `FailureBundle`; `bridge-real-suite.ts` classifies it (Stage 1 + optional Stage 2);
`heal-real-suite.ts` (`healFailure`) runs the full packaged `@shl/healer` → `@shl/reviewer` → `@shl/publisher` loop
against a third-party site, injecting the suite's own POM root as the editable layer (the
`pom-editor` generalisation). Before healing, the broken locator is **attributed on the live page**: `locator-chain.ts` splits the
error's chained locator into prefixes and `locator-probe.mjs` counts each one in the suite's own
Playwright, so the first prefix matching nothing is the segment that drifted (the static guess picks
the wrong segment of chains like `locator('nav').first().locator(…)`). The browser helpers
(`*.mjs`) run with cwd = the suite; `SHL_PAGE_INIT` names a module (`(page) => Promise<void>`) they
run before navigation, e.g. the suite's `src/drift/page-init.ts`, so they see injected drift.
The failing page is read from the
**trace**: `trace-dom.ts` rebuilds the failing attempt's last main-frame DOM snapshot (resolving
Playwright's subtree references). The probe counts against it (`locator-probe.mjs html:<file>`) and the
healer drafts DOM candidates from it. The live URL is the fallback, since a reload only shows a page's
first state. `toBundle` also reads diagnostics from the trace, scoped to uncaught page errors and failed
requests to the app's own origin (live third-party noise is excluded). The healer's first candidate
source is `@shl/healer` `dom-similarity.ts`. It proposes hook renames (similar values, plural-insensitive,
or the sole value the POM doesn't name), copy changes for `getByText`, and label-anchored containers
when a refactor changed a selector's shape (`.group.wpm .bottom` → `[…resultStat]:has(:text-is("wpm"))
[…resultStatValue]`). `pom-editor` `applyTemplateRemap`/`applyTemplateRewrite` keep template-built
selectors' edits inside the POM method. `heal-bench.ts` scores attribution and heals against that drift
catalog. It runs a baseline, heals a case that is green on the baseline, and scores `healedSelector:
null` entries as negative controls that must NOT heal. `harvest-corpus.ts` builds the GATE 1 corpus from real
failures under one controlled cause each: catalog drifts, or `scripts/faults/*.mts` page hooks
injected through the suite's `PAGE_HOOK` fixture. `demo-compound.ts` is the offline compounding proof — a fake agent +
fake KB replaying one locator-drift class 20× through the real `classifyStage2`, showing LLM
calls/cost collapse after a simulated Harvester promotion.

## Key environment variables

- `PLAYWRIGHT_AGENTS_DISABLE` — kill switch.
- `SHL_AGENT_ENABLED` — opt into the live LLM/agent classifier (tests/demos are offline-deterministic
  by default).
- `DATABASE_URL` / `SHL_LOOP_DATABASE_URL` / `SHL_HARVESTER_DATABASE_URL` (+ `_PASSWORD`) — the Postgres
  roles for the live KB.
- `SHL_CLASSIFIER_MODEL` (local server model id) / `SHL_HEALER_MODEL` (opencode `<provider>/<model>`);
  `SHL_LOCAL_BASE_URL` (default `http://localhost:1234/v1`) + `SHL_LOCAL_*` tuning; `SHL_SUITE_DIR` for
  the classifier's spec + POM pre-load.
- `SHL_PAGE_INIT` — page hook module for the live browser helpers (see External-suite host).

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, use the graph before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. For a precise structural lookup, run a terse `file:line` command — `graphify def NAME`, `graphify callers NAME` / `graphify callees NAME` (add `--depth 3` for callers of callers), `graphify chain FROM TO`, `graphify importers FILE`, `graphify tests NAME`, or `graphify outline FILE`; `callers` already cross-checks with rg, so do not grep again to confirm. Use `graphify query "<question>"` for a broad question about how a feature spans files. Read raw files only for the lines these commands point to. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
