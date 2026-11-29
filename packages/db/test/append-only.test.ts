// Proves the append-only guarantee on `heals` via BOTH mechanisms:
//   1. role grant   — the loop role has no UPDATE/DELETE privilege (permission denied)
//   2. trigger      — even the owner/superuser is blocked by trg_heals_append_only
//
// Requires a migrated database. Env:
//   DATABASE_URL            owner/superuser connection (ran the migrations)
//   SHL_LOOP_DATABASE_URL   connection as the shl_loop role
//
// Offline (no DB URLs) the suite SKIPS cleanly so `pnpm test` stays green; set both URLs (and run
// `pnpm migrate`) to actually exercise it against a real Postgres.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

const ownerUrl = process.env.DATABASE_URL;
const loopUrl = process.env.SHL_LOOP_DATABASE_URL;

if (!ownerUrl || !loopUrl) {
  test(
    "append-only guarantee (skipped: set DATABASE_URL + SHL_LOOP_DATABASE_URL to run)",
    { skip: true },
    () => {},
  );
} else {
  // heals is append-only, so rows from earlier runs can never be cleaned up: scope every query to
  // this run's own test_id, or a second run against the same database would count stale rows.
  const TEST_ID = `spec:append-only:${randomUUID()}`;
  const owner = new Client({ connectionString: ownerUrl });
  const loop = new Client({ connectionString: loopUrl });

  before(async () => {
    await owner.connect();
    await loop.connect();
  });

  after(async () => {
    await owner.end();
    await loop.end();
  });

  test("loop role can INSERT into heals", async () => {
    await loop.query(
      `INSERT INTO heals (heal_id, test_id, original_locator, new_locator,
          classifier_confidence, model_version, prompt_hash, trace_id, outcome)
       VALUES (gen_random_uuid(), $1, 'getByText(old)', 'getByRole(button)',
          0.91, 'claude-opus-4-8@test', 'deadbeef', 'trace-1', 'pending')`,
      [TEST_ID],
    );
    const { rows } = await loop.query(
      "SELECT count(*)::int AS n FROM heals WHERE test_id = $1",
      [TEST_ID],
    );
    assert.equal(rows[0].n, 1);
  });

  test("loop role CANNOT UPDATE heals (role grant)", async () => {
    await assert.rejects(
      () => loop.query("UPDATE heals SET outcome = 'merged' WHERE test_id = $1", [TEST_ID]),
      /permission denied/i,
    );
  });

  test("loop role CANNOT DELETE from heals (role grant)", async () => {
    await assert.rejects(
      () => loop.query("DELETE FROM heals WHERE test_id = $1", [TEST_ID]),
      /permission denied/i,
    );
  });

  test("owner CANNOT UPDATE heals (immutability trigger)", async () => {
    await assert.rejects(
      () => owner.query("UPDATE heals SET outcome = 'merged' WHERE test_id = $1", [TEST_ID]),
      /append-only/i,
    );
  });

  test("owner CANNOT DELETE from heals (immutability trigger)", async () => {
    await assert.rejects(
      () => owner.query("DELETE FROM heals WHERE test_id = $1", [TEST_ID]),
      /append-only/i,
    );
  });

  // 0004: heal outcomes accrue as append-only events, so the middle loop CAN record a
  // pending->terminal transition (which the immutable `heals` row could not).
  test("loop role can record a heal outcome event (the middle-loop path)", async () => {
    const { rows } = await loop.query<{ heal_id: string }>(
      "SELECT heal_id FROM heals WHERE test_id = $1 LIMIT 1",
      [TEST_ID],
    );
    const healId = rows[0]!.heal_id;
    await loop.query(
      `INSERT INTO heal_outcomes (outcome_id, heal_id, outcome, pr_number)
       VALUES (gen_random_uuid(), $1, 'merged', 42)`,
      [healId],
    );
    const { rows: latest } = await loop.query(
      "SELECT outcome FROM heal_outcomes WHERE heal_id = $1 ORDER BY observed_at DESC LIMIT 1",
      [healId],
    );
    assert.equal(latest[0].outcome, "merged");
  });

  test("heal_outcomes is append-only too (owner cannot UPDATE)", async () => {
    await assert.rejects(
      () => owner.query("UPDATE heal_outcomes SET outcome = 'rejected'"),
      /append-only/i,
    );
  });
}
