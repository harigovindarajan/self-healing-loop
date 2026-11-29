/**
 * The persistence seam — the orchestrator's ONLY contact with @shl/db.
 *
 * Both writes go through the LOOP role (`loopClient()`): a `classifications` row per classified
 * failure and an APPEND-ONLY `heals` row per published heal (the `heals` table is enforced
 * append-only by a DB trigger — migration 0003 — so we only ever INSERT, never UPDATE).
 *
 * Why a seam and not a direct `loopClient()` call: refinement C says the full provenance must reach
 * the persisted rows, and the hard offline rule says no test may open a real Pool. So the
 * orchestrator depends on the {@link LoopPersistence} INTERFACE; production wires
 * {@link loopPersistence} (which lazily constructs the pg Pool on first write — importing this
 * module opens nothing), and tests pass an in-memory fake. The `import { loopClient }` lives behind
 * a function, so merely importing the orchestrator never requires `SHL_LOOP_DATABASE_URL`.
 */
import type { Stage2Classification } from "@shl/classifier";
import type { HealResult } from "@shl/healer";

/** The `classifications` row the orchestrator persists (mirrors migration 0001 columns). */
export interface ClassificationRow {
  failureId: string;
  testId: string;
  bucket: string;
  confidence: number;
  /** jsonb: heuristic hits + llm reasoning + provenance. Full, untrimmed (refinement C). */
  evidence: unknown;
  /** Shadow mode never auto-merges, so this is always true here. */
  shadowOnly: boolean;
}

/** The append-only `heals` row the orchestrator persists (mirrors migration 0001 columns). */
export interface HealRow {
  healId: string;
  testId: string;
  failureId: string;
  originalLocator: string;
  newLocator: string;
  classifierConfidence: number;
  modelVersion: string;
  promptHash: string;
  traceId: string;
  prNumber: number | null;
  /** Always "pending" at insert time — outcome is later set by the human merge/revert flow. */
  outcome: "pending";
}

/** The injected persistence surface. Two append-only writes, both via the loop role. */
export interface LoopPersistence {
  /** Upsert the `classifications` row for a failure (PK = failureId). */
  saveClassification(row: ClassificationRow): Promise<void>;
  /** INSERT one append-only `heals` row. Never updates. */
  saveHeal(row: HealRow): Promise<void>;
}

/**
 * Map a Stage-2 classification + the originating bundle into a `classifications` row, carrying the
 * full provenance into the jsonb `evidence` column (refinement C: nothing trimmed).
 */
export function classificationRowFrom(
  failureId: string,
  testId: string,
  c: Stage2Classification,
): ClassificationRow {
  return {
    failureId,
    testId,
    bucket: c.bucket,
    confidence: c.confidence,
    evidence: {
      heuristic_hits: c.evidence.hits,
      rule: c.evidence.rule,
      source: c.source,
      route: c.route ?? null,
      provenance: c.provenance,
    },
    shadowOnly: true,
  };
}

/**
 * Map a published heal into an append-only `heals` row, pulling the locators off the heal target
 * and the audit fields off the FULL provenance (model_version / prompt_hash / trace_id / confidence).
 */
export function healRowFrom(
  failureId: string,
  testId: string,
  originalLocator: string,
  newLocator: string,
  heal: HealResult,
  prNumber: number | null,
): HealRow {
  const p = heal.provenance;
  return {
    healId: heal.healId,
    testId,
    failureId,
    originalLocator,
    newLocator,
    classifierConfidence: p.confidence,
    modelVersion: p.model,
    promptHash: p.promptHash,
    traceId: p.traceId,
    prNumber,
    outcome: "pending",
  };
}

/**
 * The production persistence adapter. Lazily resolves `loopClient()` on first write — so importing
 * this module (and therefore the orchestrator) requires NO `SHL_LOOP_DATABASE_URL` and opens NO
 * Pool until something is actually persisted. `getPool` is injectable purely so a higher-level
 * integration test could substitute a real test Pool; the unit tests never touch this path.
 */
export function loopPersistence(
  getPool: () => Promise<{ query: (sql: string, params: unknown[]) => Promise<unknown> }>,
): LoopPersistence {
  return {
    async saveClassification(row) {
      const pool = await getPool();
      await pool.query(
        `INSERT INTO classifications (failure_id, test_id, bucket, confidence, evidence, shadow_only)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (failure_id) DO UPDATE
           SET bucket = EXCLUDED.bucket,
               confidence = EXCLUDED.confidence,
               evidence = EXCLUDED.evidence,
               shadow_only = EXCLUDED.shadow_only`,
        [row.failureId, row.testId, row.bucket, row.confidence, JSON.stringify(row.evidence), row.shadowOnly],
      );
    },
    async saveHeal(row) {
      const pool = await getPool();
      // INSERT only — `heals` is append-only (migration 0003 blocks UPDATE/DELETE).
      await pool.query(
        `INSERT INTO heals
           (heal_id, test_id, failure_id, original_locator, new_locator, classifier_confidence,
            model_version, prompt_hash, trace_id, pr_number, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          row.healId, row.testId, row.failureId, row.originalLocator, row.newLocator,
          row.classifierConfidence, row.modelVersion, row.promptHash, row.traceId,
          row.prNumber, row.outcome,
        ],
      );
    },
  };
}

/** Offline/shadow persistence that records rows in memory and opens no DB — used by tests + dry runs. */
export function inMemoryPersistence(): LoopPersistence & {
  classifications: ClassificationRow[];
  heals: HealRow[];
} {
  const classifications: ClassificationRow[] = [];
  const heals: HealRow[] = [];
  return {
    classifications,
    heals,
    async saveClassification(row) {
      const existing = classifications.findIndex((r) => r.failureId === row.failureId);
      if (existing >= 0) classifications[existing] = row;
      else classifications.push(row);
    },
    async saveHeal(row) {
      heals.push(row); // append-only mirror of the DB contract.
    },
  };
}
