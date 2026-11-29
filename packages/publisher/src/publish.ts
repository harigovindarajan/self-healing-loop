/**
 * The thin `publish()` entry point: build the full audit body, WRITE it as the draft-PR artifact
 * under `test-results/pull-requests/<heal_id>.md`, and (optionally, behind the flag) hand it to the
 * GitHub seam to open a DRAFT PR.
 *
 * The on-disk artifact is the source of truth in SHADOW mode: even when no PR is opened, the heal's
 * full provenance is persisted to a file a human can review. `publish()` itself is thin — all the
 * audit rendering lives in {@link buildPrBody} (refinement C), and all GitHub behaviour lives behind
 * {@link GithubPublisher} (selected by a flag, defaulting to the no-op offline adapter).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildPrBody, defaultPrTitle } from "./pr-body.js";
import {
  noopGithubPublisher,
  type GithubPublisher,
  type DraftPrResult,
} from "./github.js";
import type { PublishPayload } from "./types.js";

/** Repo-relative directory the draft-PR artifacts are written to. */
export const PR_ARTIFACT_DIR = join("test-results", "pull-requests");

/** Compute the artifact path for a heal under a given base directory. */
export function artifactPathFor(healId: string, baseDir = process.cwd()): string {
  return join(baseDir, PR_ARTIFACT_DIR, `${healId}.md`);
}

/** Options for {@link publish}. Everything side-effecting is injected so tests stay offline. */
export interface PublishOptions {
  /**
   * Base directory the artifact tree is rooted at. Defaults to `process.cwd()`; tests pass a temp
   * dir so the write is hermetic.
   */
  baseDir?: string;
  /**
   * The GitHub seam. Defaults to {@link noopGithubPublisher} (opens NO PR — SHADOW/offline). The
   * orchestrator passes the live Octokit adapter behind this same interface when the flag is set.
   */
  github?: GithubPublisher;
  /**
   * When true, also call the GitHub seam to open a DRAFT PR after writing the artifact. Defaults to
   * false: in SHADOW/offline mode we persist the artifact and open nothing.
   */
  openPr?: boolean;
  /** PR head branch (only used when `openPr` is true). */
  head?: string;
  /** PR base branch (only used when `openPr` is true). Defaults to "main". */
  base?: string;
  /** Repo owner (only used when `openPr` is true). */
  owner?: string;
  /** Repo name (only used when `openPr` is true). */
  repo?: string;
}

/** What {@link publish} returns: where the artifact landed, plus any draft-PR result. */
export interface PublishResult {
  /** Absolute path to the written draft-PR artifact. */
  path: string;
  /** The draft-PR result when `openPr` was set; null when only the artifact was written. */
  pr: DraftPrResult | null;
}

/**
 * Build the audit body, write `test-results/pull-requests/<heal_id>.md` (creating dirs as needed),
 * and optionally open a DRAFT PR via the injected GitHub seam.
 *
 * The body carries the FULL, untrimmed provenance (refinement C). Draft-only is structurally
 * guaranteed by {@link GithubPublisher}; there is no path here that opens a non-draft PR.
 */
export async function publish(
  payload: PublishPayload,
  options: PublishOptions = {},
): Promise<PublishResult> {
  const {
    baseDir = process.cwd(),
    github = noopGithubPublisher,
    openPr = false,
    head,
    base = "main",
    owner,
    repo,
  } = options;

  const body = buildPrBody(payload);
  const path = artifactPathFor(payload.healId, baseDir);

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body, "utf8");

  let pr: DraftPrResult | null = null;
  if (openPr) {
    if (!owner || !repo || !head) {
      throw new Error(
        "publish({ openPr: true }) requires owner, repo and head to open a draft PR.",
      );
    }
    pr = await github.openDraftPr({
      owner,
      repo,
      head,
      base,
      title: defaultPrTitle(payload),
      body,
    });
  }

  return { path, pr };
}
