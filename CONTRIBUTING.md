# Contributing

Thanks for your interest in improving self-healing-loop. For bug reports or larger changes
(a new candidate source, a classifier rule, a change to a guardrail), please
[open an issue](https://github.com/harigovindarajan/self-healing-loop/issues) first so the
approach can be agreed before you invest in a PR. By contributing, you agree that your
contributions are licensed under the [MIT license](LICENSE).

New to the project? [`docs/how-it-works.md`](docs/how-it-works.md) explains the workflow in plain
English; [`CLAUDE.md`](CLAUDE.md) and the [README](README.md) are the technical reference.

## The two things to know

**The layering is a build test.** `@shl/core` imports nothing else in the workspace, and the seven
adapters (`collector`, `classifier`, `router`, `reviewer`, `healer`, `publisher`, `harvester`) may
import `@shl/core` only, never each other. Only `@shl/orchestrator` (and the `scripts/` host) wire
adapters together. `pnpm lint:boundaries` fails the build otherwise. This is what keeps the Healer
away from test and product code, so if a change seems to need an adapter-to-adapter import, the
shared type belongs in core.

**The reviewer guardrails are not negotiable.** `packages/reviewer/src/guardrails/` encodes the
hard rules: draft PRs only, POM files only, never weaken an assertion, a 20-line diff cap, no test
deletion, the repeated-fix and heal-masks-a-bug detectors, the append-only audit and the kill
switch. Each has a red and a green test. A change that loosens one needs an issue and a clear
rationale first.

## Changing the classifier

Heuristic rules live in `packages/classifier/src/heuristics.ts`. A rule change must keep
**GATE 1** green (`packages/classifier/test/gate1.test.ts`): precision ≥ 0.90 on locator-drift and
no bucket below 0.70, over at least 30 labelled fixtures. Add fixtures for the case you're fixing.
The corpus in `test/fixtures/labelled/` is harvested from real failures with
`pnpm exec tsx scripts/harvest-corpus.ts`; each fixture's bucket is known by construction, not
by reading its message.

## Changing the healer

Candidate sources live in `packages/healer/src/` (`dom-similarity.ts` for DOM candidates,
`pom-editor.ts` for edits). A healer change should hold on the heal bench, including its negative
controls: `pnpm exec tsx scripts/heal-bench.ts` against a suite with a drift catalog. Run live
loops one at a time with at most 4 workers; a third-party site may rate-limit you.

## Before you open a PR

```bash
pnpm build             # type-check every package (runs the boundary lint first)
pnpm test              # every package, including GATE 1
pnpm test:scripts      # the scripts/ host
pnpm lint:boundaries   # the layering rules
```

All four must be green. Tests are offline and deterministic by default; nothing needs a database,
a model or the network unless you opt in.
