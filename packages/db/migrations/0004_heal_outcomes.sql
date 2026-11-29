-- 0004_heal_outcomes.sql — make heal outcomes recordable without breaking the append-only audit.
--
-- `heals` (0001) is immutable: 0003 installs a BEFORE UPDATE/DELETE trigger and 0002 grants the
-- loop/harvester roles only SELECT, INSERT. A heal inserted at PR-creation time as outcome='pending'
-- therefore had no path — for any role, including the owner — to ever transition to merged/reverted
-- or set outcome_at. That blocked HANDOFF §4's middle loop ("PR outcome -> labelled training row ->
-- calibrates thresholds").
--
-- Fix (preserves the immutable-audit guardrail): outcomes accrue as append-only EVENTS here rather
-- than as in-place edits on `heals`. heals.outcome stands only as the at-creation snapshot
-- ('pending'); the authoritative, evolving outcome is the latest event for a heal in this log.

CREATE TABLE heal_outcomes (
  outcome_id  uuid PRIMARY KEY,
  heal_id     uuid NOT NULL REFERENCES heals,
  outcome     text NOT NULL CHECK (outcome IN ('pending','merged','reverted','edited-merged','rejected')),
  pr_number   int,
  note        text,
  observed_at timestamptz NOT NULL DEFAULT now()
);

-- Latest-outcome-per-heal lookups, and middle-loop calibration scans by outcome over time.
CREATE INDEX idx_heal_outcomes_heal    ON heal_outcomes (heal_id, observed_at DESC);
CREATE INDEX idx_heal_outcomes_outcome ON heal_outcomes (outcome, observed_at);

-- Same append-only guarantee as heals. Generalize 0003's block function to name its own table via
-- TG_TABLE_NAME (for `heals` the emitted message stays "heals is append-only: <OP> ...").
CREATE OR REPLACE FUNCTION shl_block_heals_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_heal_outcomes_append_only
  BEFORE UPDATE OR DELETE ON heal_outcomes
  FOR EACH ROW EXECUTE FUNCTION shl_block_heals_mutation();

-- The loop records outcomes; the harvester reads them for calibration. Append-only for both
-- (SELECT + INSERT only — NO UPDATE / NO DELETE), consistent with the heals audit.
GRANT SELECT, INSERT ON heal_outcomes TO shl_loop, shl_harvester;
