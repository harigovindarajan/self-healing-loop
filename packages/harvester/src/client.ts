/**
 * The DB seam for the Harvester — ONE narrow interface so the live pg Pool and the offline fake are
 * interchangeable and chosen by passing a value, never by editing call sites (refinement A).
 *
 * The Harvester never imports @shl/db directly: production wires
 *   `harvesterClient().query.bind(harvesterClient())`
 * into {@link HarvesterClient.query}; unit tests pass a fake that serves canned rows and records the
 * writes. The interface is exactly the `query(sql, params)` subset of `pg.Pool` we use — nothing
 * more — so the package stays `pg`-free and fully offline-testable.
 *
 * Why an interface, not a thunk: the weekly harvest issues many reads and writes inside one logical
 * pass, so a single bound `query` is the whole contract. The Harvester role (HANDOFF §2.8) is the
 * only role granted UPDATE/DELETE on `patterns` and `locator_strategies`; binding the harvester pool
 * here is what enforces that least-privilege boundary by construction.
 */

/** A single returned row — column name → value, exactly as `pg` hands it back. */
export type Row = Record<string, unknown>;

/** The result of a query: just the rows (the only field the Harvester reads). */
export interface QueryResult {
  rows: Row[];
}

/**
 * The Harvester's database seam. Mirrors `pg.Pool.query(text, params)`; the caller binds the
 * harvester-role pool. Tests inject a fake implementing only this.
 */
export interface HarvesterClient {
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
}
