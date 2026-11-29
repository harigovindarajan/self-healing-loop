/**
 * @shl/publisher — turns a reviewed heal + its FULL provenance into a draft-PR artifact.
 *
 * Two responsibilities, cleanly split:
 *   1. {@link buildPrBody} — a pure BUILDER that assembles every provenance field (trace link,
 *      classifier reasoning, confidence, diff, prior heals, model version, prompt hash, reviewer
 *      decision) into a markdown body. Nothing is trimmed (refinement C).
 *   2. {@link publish} — a thin writer that persists the body to
 *      `test-results/pull-requests/<heal_id>.md` and, behind a flag, hands it to the GitHub seam.
 *
 * The GitHub side lives behind {@link GithubPublisher}: the offline {@link noopGithubPublisher}
 * opens NO PR, and the {@link octokitGithubPublisher} stub keeps `octokit.rest.pulls.create` behind
 * the same interface, hard-coded to `draft: true`, selected by a flag — never flipping draft→ready.
 *
 * Boundary: imports @shl/core ONLY (via the structural shapes in ./types). It does not import any
 * other adapter, and it does not import octokit.
 */
export const PACKAGE_NAME = "@shl/publisher" as const;

export { buildPrBody, defaultPrTitle, PR_BODY_SECTIONS } from "./pr-body.js";
export {
  publish,
  artifactPathFor,
  PR_ARTIFACT_DIR,
  type PublishOptions,
  type PublishResult,
} from "./publish.js";
export {
  noopGithubPublisher,
  octokitGithubPublisher,
  type GithubPublisher,
  type DraftPrRequest,
  type DraftPrResult,
} from "./github.js";
export type {
  PublishPayload,
  HealProvenance,
  PriorHeal,
  ClassifierReasoning,
  ReviewDecision,
  GuardrailRunRecord,
  HealTarget,
} from "./types.js";
