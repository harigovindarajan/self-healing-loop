-- 0002_roles_grants.sql — two roles + append-only grants (HANDOFF §2.8).
-- Primary append-only mechanism for `heals`: the loop role is never granted UPDATE/DELETE on it.
-- Dev-default passwords are baked in here; the migration runner ALTERs them from
-- SHL_LOOP_PASSWORD / SHL_HARVESTER_PASSWORD when those env vars are set.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'shl_loop') THEN
    CREATE ROLE shl_loop LOGIN PASSWORD 'loop';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'shl_harvester') THEN
    CREATE ROLE shl_harvester LOGIN PASSWORD 'harvester';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO shl_loop, shl_harvester;

-- Loop role: append-only on heals (SELECT + INSERT only — NO UPDATE / NO DELETE).
GRANT SELECT, INSERT ON heals TO shl_loop;
GRANT SELECT, INSERT, UPDATE ON classifications, flake_signatures, locator_strategies TO shl_loop;
GRANT SELECT ON patterns TO shl_loop;

-- Harvester role: privileged on patterns + locator_strategies (promotions/demotions).
-- `heals` stays append-only for the harvester too.
GRANT SELECT, INSERT ON heals TO shl_harvester;
GRANT SELECT, INSERT, UPDATE, DELETE ON patterns TO shl_harvester;
GRANT SELECT, INSERT, UPDATE, DELETE ON locator_strategies TO shl_harvester;
GRANT SELECT, INSERT, UPDATE ON classifications, flake_signatures TO shl_harvester;
