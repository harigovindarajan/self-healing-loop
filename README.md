# self-healing-loop

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Version](https://img.shields.io/github/v/tag/harigovindarajan/self-healing-loop?label=version)

> **New to this project?** Read [How it works](docs/how-it-works.md), a plain-English guide to the
> whole workflow with a glossary, then try the [interactive walkthrough](https://harigovindarajan.github.io/self-healing-loop/heal-loop-walkthrough.html).
> This README is the technical reference.

A self-healing loop for Playwright/TypeScript test suites. It watches a suite fail, classifies *why*
(5 buckets), and for **locator-drift** failures auto-proposes a repair as a **draft PR** — never
auto-merged. A Postgres knowledge base + a weekly Harvester make each heal cheaper over time
(cost-per-heal trends down as failure volume grows).

This repo is the **framework** — it runs *against* an external Playwright suite and does not bundle an
app under test. The reference suite is `monkeytype-e2e` (a sibling repo that tests live
monkeytype.com); the loop ingests its standard Playwright `results.json`.

> Not affiliated with or endorsed by Monkeytype. monkeytype.com is used only as a public test target.

![self-healing-loop architecture](docs/architecture.png)

<sub>Source: [`docs/architecture.html`](docs/architecture.html), a single-file page with the inline SVG.</sub>

[`docs/heal-loop-walkthrough.html`](https://harigovindarajan.github.io/self-healing-loop/heal-loop-walkthrough.html) is an interactive walkthrough: open it in a browser and step
real failures from the heal bench, the live site and the GATE 1 corpus through every stage of the loop.

## Layout

- `packages/*` — the framework: `@shl/core` (domain kernel) + seven adapters (`collector`,
  `classifier`, `router`, `reviewer`, `healer`, `publisher`, `harvester`) + `@shl/orchestrator` (the
  FSM that wires them) + `@shl/db` (the Postgres KB). The layering is enforced as a build test — see
  `CLAUDE.md`.
- `scripts/` — the host that drives the framework against an external suite:
  - `bridge-real-suite.ts` — read an external suite's `results.json` → classify the failure.
  - `heal-real-suite.ts` — the full packaged loop: classify → heal → review guardrails → draft PR.
  - `local-gate1.ts` — GATE 1 + latency over the labelled corpus, comparing local classifier models.
  - `shadow-classify.ts` — classify every failure in a run and record the verdicts, acting on none.
  - `heal-bench.ts` — score attribution + healing against the suite's injected-drift catalog (known answers).
  - `harvest-corpus.ts` + `faults/` — harvest the labelled GATE 1 corpus from real, controlled failures.
  - `trace-dom.ts` — the failing page rebuilt from the Playwright trace's last DOM snapshot, plus its
    diagnostics (uncaught page errors, failed same-origin requests).
  - `locator-chain.ts` + `locator-probe.mjs` — find which segment of a chained locator broke, on the
    failing page (the trace snapshot, else the live URL).
  - `aria-snapshot.mjs` — the live ARIA tree the healer drafts role/name candidates from.
  - `dom-snapshot.mjs` — the live DOM's test hooks (id, class, `data-*`) for hook-rename candidates.
  - `demo-compound.ts` — offline demo of the compounding payoff.

## Quickstart (offline — no DB, no network)

```bash
pnpm install
pnpm test            # all package suites
pnpm demo:compound   # compounding payoff: LLM cost-per-heal collapses after a rule is promoted
pnpm lint:boundaries # architecture-as-a-test (dependency-cruiser)
pnpm build           # tsc per package (boundary lint runs first)
```

## Running the live loop

> **Be gentle with live sites.** The live loop, `heal-bench.ts` and `harvest-corpus.ts` drive a real
> website. Run one live loop at a time, with at most 4 workers, and respect the target site's terms
> of use. Heavy parallel runs against monkeytype.com have triggered its rate limiting. The package
> tests and `demo:compound` are offline and never contact a site.

1. **Bring your own Postgres 16** (no Docker is shipped). Create the database, then point the loop at
   it and apply migrations:
   ```bash
   export DATABASE_URL=postgres://…                # owner role, used for migrations
   export SHL_LOOP_DATABASE_URL=postgres://…       # non-owner loop role (append-only on `heals`)
   export SHL_HARVESTER_DATABASE_URL=postgres://…  # privileged harvester role (promotions)
   pnpm migrate
   ```
2. **Enable the LLM paths**: set `SHL_AGENT_ENABLED=1`. Without it, classification falls back to the
   offline heuristics and the healer uses only KB-ranked candidates.
3. **Ingest a failure** from an external suite's report:
   ```bash
   pnpm exec tsx scripts/bridge-real-suite.ts /path/to/results.json   # classify only
   pnpm exec tsx scripts/heal-real-suite.ts                           # full heal → draft PR
   pnpm exec tsx scripts/heal-real-suite.ts --all                     # every failure in the report
   pnpm exec tsx scripts/heal-real-suite.ts --grep restart            # the first failure matching
   ```

### LLM backends

The roles are fixed. Only the models are configurable.

- **Classifier (Stage 2): a local model.** Any OpenAI-compatible server on this machine; LM Studio's
  MLX server is the default. A chat call can't read files, so the classifier **pre-loads** the
  failing spec and its page object into the prompt from the suite root. Output is constrained by
  `json_schema` (the bucket is an enum the model can't escape), and `<think>` reasoning is stripped
  before parsing. LM Studio's reasoning parser puts a thinking model's constrained output in
  `reasoning_content` and leaves `content` empty (Qwen3.6-35B-A3B does this); under a response
  format the client reads it from there.
- **Healer (hard-repair): opencode.** A local opencode server forwards to the cloud model.

```bash
export SHL_CLASSIFIER_MODEL=<id from `lms ls` / GET /v1/models>   # default qwen3.6-35b-a3b
export SHL_HEALER_MODEL=anthropic/claude-opus-4-8                  # opencode "<providerID>/<modelID>"
export SHL_SUITE_DIR=/path/to/monkeytype-e2e                       # spec + POM pre-load (SHL_E2E_DIR also works)
# optional (defaults shown):
export SHL_POM_DIRS=poms/,src/pages/,src/components/
export SHL_LOCAL_BASE_URL=http://localhost:1234/v1
export SHL_LOCAL_TIMEOUT_MS=120000           # raise it if the first call includes a JIT model load
export SHL_LOCAL_MAX_TOKENS=4096             # reasoning models spend tokens before the verdict
export SHL_LOCAL_RESPONSE_FORMAT=json_schema # | json_object | none
export SHL_LOCAL_API_KEY=lm-studio           # ignored by LM Studio
```

**Compare local models on GATE 1** (latency, per-bucket precision/recall, error rate):

```bash
pnpm exec tsx scripts/local-gate1.ts --models <model-a>,<model-b> --repeat 5 --out gate1.json
```

The gate is enforced on the **model-only** view (every fixture goes to the model, bypassing the
heuristic floor). The script also prints the production-path result.

### Where heal candidates come from

The healer reads the page **as the test saw it when it failed**: the last DOM snapshot in the failing
attempt's Playwright trace (`scripts/trace-dom.ts`). Reloading the URL would only show the page's
first state, so a result panel or a dialog that appears after interaction would be missing. The live
page is the fallback when there is no trace.

It tries at most 3 candidates. Each one is applied to the POM, re-run 3× in isolation, and then
reviewed. In order:

1. **DOM evidence** (`@shl/healer` `dom-similarity.ts`). Every candidate exists on the failing page:
   - *Hook rename*: the broken hook (`#id`, `.class`, `[attr="value"]`) is compared with every element
     carrying the same attribute. Similar values rank first, plurals aside (`testConfig →
     testConfigBar`, `leaderboardTable → leaderboardsTable`). A rename that shares no words, like
     `about → info`, is proposed only when it is the *one* value the POM never names.
   - *Copy change*: a broken `getByText('…')` is compared with the page's short texts by words
     (`bug report or feature request → bug report / feature request`).
   - *Label-anchored*: when a refactor drops the hook that named a container and keeps only a hook its
     siblings share, the container is re-found by its visible label. `.group.wpm .bottom` becomes
     `[data-ui-element="resultStat"]:has(:text-is("wpm")) [data-ui-element="resultStatValue"]`.
2. **LLM hard repair** (opencode), with the DOM candidates in its prompt as evidence.
3. **ARIA/KB ranking**: role, label, text and test-id locators from the accessibility tree (this is
   what heals a role change, `getByRole('button', …) → getByRole('link', …)`).

When the POM builds the selector from a template (`[data-nav-item="${item}"]`), the heal stays inside
the method. A new value is a remap (`${item === 'about' ? 'info' : item}`); a new selector shape is a
template rewrite around the same placeholder. Callers and specs keep passing the name they always
did. A heal without an LLM records a sha256 of its decision inputs as its `promptHash`, so its audit
row is complete.

### Heal benchmark

`heal-bench.ts` scores the loop against the suite's drift catalog (`<suite>/src/drift/catalog.ts`),
where every answer is known:

```bash
pnpm exec tsx scripts/heal-bench.ts --llm --out bench.json   # --drifts a,b · --all-cases · --workers N
```

- It runs a no-drift baseline once, then the suite once per drift.
- It scores attribution: did the live probe name the selector that drifted?
- It heals one case per drift, unpublished. The case is one whose test is green on the baseline,
  since a test that is red for another reason can't verify a heal.
- A catalog entry with `healedSelector: null` is a **negative control**: the element is deleted, not
  renamed. It scores right only when the loop *refuses* to heal it.
- The catalog covers id, class, `data-*`, text and role changes plus remove controls; the summary
  breaks results down by change type.

### GATE 1 corpus

GATE 1 (`packages/classifier/test/gate1.test.ts`, part of `pnpm test`) holds the classifier to
locator-drift precision ≥ 0.90 with no bucket below 0.70, over at least 30 labelled fixtures. Most of
them are real failures of the reference suite on the live site, each run under one controlled cause:

```bash
pnpm exec tsx scripts/harvest-corpus.ts             # all conditions · --only a,b · --cap N · --dry-run
```

A drift from the catalog (`locator-drift`), or a fault module from `scripts/faults/` injected through
the suite's `PAGE_HOOK` fixture: a slow first response (`timing-flake`), a failing or unreachable
backend (`environment`), a word list the app rejects (`data`), and product regressions
(`real-regression`). Bundles are built by the same `toBundle` the loop uses, with diagnostics from the
trace. Remove controls aren't harvested: from the failure alone, a deleted element looks exactly like
a renamed one. It's the healer that refuses those.

### Shadow mode

Classify **every** failure in a run, the way production would, and record what the loop would have
done. Nothing is healed, quarantined, ticketed or PR'd:

```bash
pnpm exec tsx scripts/shadow-classify.ts /path/to/results.json   # or set SHL_E2E_DIR
#   --heuristic-only   no model calls (no LM Studio needed)
#   --force-model      also ask the model where the heuristics already decided, to compare the two
#   --db               also upsert each verdict into `classifications` (shadow_only = true)
#   --limit N          only the first N failures
#   --summary-json FILE  also write the run's counts as one JSON object (for CI and dashboards)
```

Each failure becomes one JSONL line in `shadow/` (gitignored). The line holds the heuristic verdict,
the production verdict and its source, the model's answer, latency or error, and whether a retry
passed. The run ends with a summary: bucket counts, model p50/p95, error rate, and where the model and
heuristics disagree. The very last line is a single greppable tally, for example
`SHADOW 4 failures | locator-drift 1 | timing-flake 1 | real-regression 1 | data 1 | human 0 | model errors 0/0`,
and `--summary-json` writes the same counts to a file. Each line also has an empty `humanLabel`. Fill it in with the true bucket, and
labelled lines can grow the GATE 1 corpus. Run the suite with retries enabled (e.g.
`--retries=1`) so flakes are detectable.

**Kill switch:** `PLAYWRIGHT_AGENTS_DISABLE=1` aborts the loop at the next transition, before any model call, DB write or file edit. A step already running (such as the 3× rerun) finishes first. The DB-backed flag is a hook only: no table stores it yet.

## Requirements

Node ≥ 24, pnpm 10. Healed PRs are always drafts — a human merges. See `CLAUDE.md` for the
architecture and the layering rules.

## License

[MIT](LICENSE) © 2026 Hari Govindarajan. Contributions welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
