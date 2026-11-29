/**
 * The GitHub side of publishing, behind ONE interface so the live Octokit path and the offline
 * no-op path are interchangeable and selected by a flag — never by editing call sites.
 *
 * SHADOW-mode rule (non-negotiable): a heal may only ever open a DRAFT pull request. Both adapters
 * below hard-code `draft: true`; there is no parameter that could flip a draft to ready. The Reviewer
 * already enforces this with its `auto-pr-only` guardrail; the Publisher refuses to provide any other
 * affordance so the property holds even if a caller is careless.
 *
 * Dependency hygiene: this module is intentionally `octokit`-FREE. The live adapter is a STUB that
 * throws if selected without a real client being wired in by the orchestrator (a later step). We do
 * not import octokit's types here, so the package stays dependency-light and fully offline-testable;
 * `octokit` remains only a declared, unused dependency until the live path is wired.
 */

/** The fields needed to open a draft PR — a structural subset of Octokit's pulls.create input. */
export interface DraftPrRequest {
  owner: string;
  repo: string;
  /** Source branch carrying the heal commit. */
  head: string;
  /** Target branch (e.g. "main"). */
  base: string;
  title: string;
  body: string;
}

/** The result of opening (or simulating) a draft PR. */
export interface DraftPrResult {
  /** PR number when a real PR was opened; null for the no-op adapter. */
  number: number | null;
  /** PR URL when known; empty string for the no-op adapter. */
  url: string;
  /** Always true — the Publisher never opens anything but a draft. */
  draft: true;
}

/**
 * The single GitHub-publish seam. The Publisher depends on THIS, not on Octokit, so the live and
 * offline implementations are swapped by passing a different value (refinement A: behaviour by
 * injected value, not by mutating a module).
 */
export interface GithubPublisher {
  /** Open a DRAFT pull request (or simulate doing so). Implementations MUST keep `draft: true`. */
  openDraftPr(req: DraftPrRequest): Promise<DraftPrResult>;
}

/**
 * The default, wired-by-flag adapter for offline/SHADOW mode: it opens NO PR and performs no
 * network I/O. It returns a draft result with a null number, so the rest of the pipeline (and the
 * on-disk artifact) is exercised end-to-end without touching GitHub.
 */
export const noopGithubPublisher: GithubPublisher = {
  async openDraftPr(_req: DraftPrRequest): Promise<DraftPrResult> {
    return { number: null, url: "", draft: true };
  },
};

/**
 * The live Octokit adapter — STUBBED and UNWIRED. It is kept behind the same {@link GithubPublisher}
 * interface so the orchestrator can select it with a flag, but it is NOT reachable in this step: it
 * throws if invoked without a real `octokit.rest.pulls.create` being supplied. The intended call,
 * preserved here as documentation of the contract, is exactly:
 *
 *     octokit.rest.pulls.create({ owner, repo, head, base, title, body, draft: true })
 *
 * Note `draft: true` is fixed; this adapter exposes no way to open a non-draft PR.
 *
 * @param createPull Injected binding of `octokit.rest.pulls.create`. Untyped against octokit on
 *                   purpose so this package stays octokit-free until the live path is wired.
 */
export function octokitGithubPublisher(
  createPull?: (args: DraftPrRequest & { draft: true }) => Promise<{
    data: { number: number; html_url: string };
  }>,
): GithubPublisher {
  return {
    async openDraftPr(req: DraftPrRequest): Promise<DraftPrResult> {
      if (!createPull) {
        throw new Error(
          "octokitGithubPublisher is a stub: no octokit.rest.pulls.create was wired in. " +
            "Use noopGithubPublisher for offline/SHADOW runs.",
        );
      }
      const { data } = await createPull({ ...req, draft: true });
      return { number: data.number, url: data.html_url, draft: true };
    },
  };
}
