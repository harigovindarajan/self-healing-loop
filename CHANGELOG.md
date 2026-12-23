# Changelog

All notable changes to **self-healing-loop** are documented here.
This project follows [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.

## [Unreleased]

- **Shadow mode ends with one line.** `shadow-classify.ts` now finishes with a single greppable
  tally (`SHADOW 4 failures | locator-drift 1 | … | human 0 | model errors 0/0`), and
  `--summary-json FILE` writes the same counts as JSON, so CI can track a run without parsing the
  human summary.

## [0.1.0] — 2026-11-29

First public release: a self-healing loop for Playwright/TypeScript suites that classifies every
failure into five buckets and proposes a draft PR for locator drift, never merging its own work.

- **The loop.** Collector → two-stage Classifier (pure heuristics, then a local model below the
  0.85 floor) → Router → Healer (POM files only, 3× green rerun) → Reviewer (non-negotiable
  guardrails, each with a red and a green test) → Publisher (draft PR) → append-only Postgres
  knowledge base and a weekly Harvester that turns fixes that keep working into rules.
- **Reads the failing page from the Playwright trace.** The last DOM snapshot of the failing
  attempt is rebuilt from the trace, so pages that only exist after interaction (a result
  screen, a dialog) can be probed and healed. The live URL is the fallback. Trace diagnostics
  (uncaught page errors and failed requests to the app's own origin) feed the classifier.
- **Candidate sources.** Hook renames by similarity (plural-insensitive) or as the sole value the
  POM doesn't name, copy changes for `getByText`, label-anchored containers when a refactor
  changed a selector's shape, proven fixes from the knowledge base, and an opencode hard repair.
  Template-built selectors are edited inside their POM method.
- **Locator attribution.** A chained locator is split into prefixes and each is counted on the
  failing page, so the segment that actually broke is the one repaired.
- **External-suite host (`scripts/`).** Runs the loop against any suite's `results.json`:
  `heal-real-suite.ts` (`--all`, `--grep`), `shadow-classify.ts`, `bridge-real-suite.ts`.
  Each heal is published on a fresh branch.
- **Measurement.** `heal-bench.ts` scores attribution and heals against a suite's drift catalog,
  including negative controls that must not heal. On the reference suite: 10/10 drifts healed
  and reviewer-approved, 4/4 deletions refused, attribution 27/27.
  `harvest-corpus.ts` builds the GATE 1 corpus from real failures under one controlled cause
  each; GATE 1 (enforced in `pnpm test`) holds on 47 fixtures with every bucket at precision 1.00.
- **Docs.** A plain-English guide (`docs/how-it-works.md`), an interactive walkthrough of real
  runs, and an architecture diagram.
