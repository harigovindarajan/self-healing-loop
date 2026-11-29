-- 0003_heals_immutable.sql — defense-in-depth immutability for the `heals` audit trail.
-- Role grants (0002) already deny UPDATE/DELETE to the loop/harvester roles. This trigger
-- additionally blocks UPDATE/DELETE for ANY connection (including the table owner / a
-- superuser), so the append-only guarantee holds independent of who is connected.

CREATE OR REPLACE FUNCTION shl_block_heals_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'heals is append-only: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_heals_append_only
  BEFORE UPDATE OR DELETE ON heals
  FOR EACH ROW EXECUTE FUNCTION shl_block_heals_mutation();
