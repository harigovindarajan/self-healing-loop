import type { HarvesterClient, QueryResult, Row } from "../../src/index.js";

/** A recorded write: the SQL text and its bound params, in call order. */
export interface RecordedQuery {
  sql: string;
  params: unknown[];
}

/**
 * Offline {@link HarvesterClient}: serves canned read rows keyed by a substring of the SQL, and
 * records every call so a test can assert exactly which INSERT/UPDATEs the harvest issued. No
 * network, no pg — this is the seam the OFFLINE rule requires.
 *
 * Reads are matched by the FIRST `fixtures` key whose substring appears in the SQL (so the test
 * supplies rows for "flake_signatures", "locator_strategies", etc.). An unmatched query returns no
 * rows, which is the honest degraded behaviour.
 */
export class FakeHarvesterClient implements HarvesterClient {
  readonly calls: RecordedQuery[] = [];
  constructor(private readonly fixtures: Record<string, Row[]>) {}

  query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    this.calls.push({ sql, params });
    for (const [needle, rows] of Object.entries(this.fixtures)) {
      if (sql.includes(needle)) return Promise.resolve({ rows });
    }
    return Promise.resolve({ rows: [] });
  }

  /** Calls whose SQL contains `needle`, for write assertions. */
  callsMatching(needle: string): RecordedQuery[] {
    return this.calls.filter((c) => c.sql.includes(needle));
  }
}
