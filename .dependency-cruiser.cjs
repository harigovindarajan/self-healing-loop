// @ts-check
/**
 * Boundary lint — the architecture as a build test (Foundations, Principle D).
 *
 * Two rules FAIL the build:
 *   1. core-is-an-island   — packages/core must not import any other @shl/* package.
 *   2. no-adapter-to-adapter — an adapter package (collector / classifier / router / reviewer /
 *      healer / publisher / harvester) must not import another adapter package. Each may import
 *      @shl/core (its only allowed cross-package dependency).
 *
 * packages/orchestrator is intentionally EXEMPT — it is the only package permitted to wire all the
 * others together.
 *
 * The SOURCE side is matched on the on-disk `packages/<name>/` layout; the TARGET side is matched on
 * the unresolved `@shl/<name>` workspace specifier (workspace packages resolve to that bare name, not
 * to a relative path). Both are name-anchored, so a future `packages/router` etc. is governed
 * automatically the moment its directory + `@shl/router` import appear — no edit to this file needed.
 *
 * @type {import('dependency-cruiser').IConfiguration}
 */

// The seven adapter package names, kept in one place so both rules stay in sync.
const ADAPTERS = "collector|classifier|router|reviewer|healer|publisher|harvester";

module.exports = {
  forbidden: [
    {
      name: "core-is-an-island",
      comment:
        "packages/core is the shared domain kernel: it must depend on NOTHING in the workspace " +
        "except itself. If core needs another package's type, the type belongs in core.",
      severity: "error",
      from: { path: "^packages/core/" },
      // Any sibling @shl/* package (core never imports itself by its own alias).
      to: { path: "^@shl/(?!core$)[^/]+$" },
    },
    {
      name: "no-adapter-to-adapter",
      comment:
        "Adapter packages (collector/classifier/router/reviewer/healer/publisher/harvester) may " +
        "import @shl/core ONLY, never each other. Only packages/orchestrator may wire adapters " +
        "together. Cross-adapter coupling would let the Healer reach test/product code — the exact " +
        "thing the layering forbids.",
      severity: "error",
      // Capture the SOURCE adapter's name in group $1 …
      from: { path: `^packages/(${ADAPTERS})/` },
      to: {
        // … flag any import of an adapter's @shl/* alias …
        path: `^@shl/(${ADAPTERS})$`,
        // … EXCEPT the source's own package ($1 = the captured `from` name), so an adapter importing
        // itself stays legal and only true cross-adapter edges fail.
        pathNot: "^@shl/$1$",
      },
    },
    {
      name: "providers-is-a-leaf",
      comment:
        "packages/providers is the LLM-backend leaf: it implements the @shl/core seams and may " +
        "import @shl/core ONLY. It must never import an adapter — concrete backends are selected and " +
        "injected by the hosts (orchestrator / scripts), so a provider never reaches loop logic.",
      severity: "error",
      from: { path: "^packages/providers/" },
      to: { path: "^@shl/(?!core$)[^/]+$" },
    },
    {
      name: "no-adapter-to-providers",
      comment:
        "Adapters depend on the @shl/core seams, never on a concrete LLM backend. Only " +
        "packages/orchestrator (and the unconstrained scripts host) may import @shl/providers and " +
        "wire a backend in. An adapter reaching @shl/providers would hardcode a provider choice into " +
        "loop logic — exactly what the provider-agnostic seam exists to prevent.",
      severity: "error",
      from: { path: `^packages/(${ADAPTERS})/` },
      to: { path: "^@shl/providers$" },
    },
  ],
  options: {
    // Only follow first-party source; never crawl into node_modules or build output.
    doNotFollow: { path: "node_modules" },
    exclude: {
      path: "(/dist/|/node_modules/|/test/|\\.test\\.ts$)",
    },
    tsConfig: { fileName: "tsconfig.base.json" },
    tsPreCompilationDeps: true,
  },
};
