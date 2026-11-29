-- 0001_schema.sql — knowledge-base schema (design doc §06).
-- Five tables. JSONB where the schema is genuinely flexible, typed columns where it isn't.
-- Created in FK-safe order: classifications before heals (heals.failure_id -> classifications).

CREATE TABLE classifications (
  failure_id  uuid PRIMARY KEY,
  test_id     text NOT NULL,
  bucket      text CHECK (bucket IN ('locator-drift','timing-flake','real-regression','environment','data')),
  confidence  numeric(3,2),
  evidence    jsonb NOT NULL,            -- {heuristic_hits, llm_reasoning, trace_excerpts}
  human_label text,                       -- filled by reviewer / weekly audit
  shadow_only boolean DEFAULT true,
  created_at  timestamptz DEFAULT now()
);

CREATE TABLE heals (
  heal_id               uuid PRIMARY KEY,
  test_id               text NOT NULL,
  failure_id            uuid REFERENCES classifications,
  original_locator      text NOT NULL,
  new_locator           text NOT NULL,
  classifier_confidence numeric(3,2) NOT NULL,
  model_version         text NOT NULL,    -- e.g. claude-opus-4-8@2026-04
  prompt_hash           text NOT NULL,    -- sha256 of system+user prompt
  trace_id              text NOT NULL,    -- trace ref
  pr_number             int,
  outcome               text CHECK (outcome IN ('pending','merged','reverted','edited-merged','rejected')),
  outcome_at            timestamptz,
  created_at            timestamptz DEFAULT now()
);

CREATE TABLE locator_strategies (
  strategy_id     uuid PRIMARY KEY,
  pattern         text NOT NULL,          -- e.g. 'getByRole(button, name)' or 'data-testid prefix=qa-'
  stability_score numeric(4,3) DEFAULT 0.500,
  usage_count     int DEFAULT 0,
  success_rate    numeric(4,3) DEFAULT 0.500,
  last_used_at    timestamptz,
  demoted         boolean DEFAULT false
);

CREATE TABLE flake_signatures (
  signature_hash    text PRIMARY KEY,
  test_ids          text[] NOT NULL,
  occurrence_count  int DEFAULT 1,
  first_seen        timestamptz DEFAULT now(),
  last_seen         timestamptz DEFAULT now(),
  exemplar_trace_id text
);

CREATE TABLE patterns (
  pattern_id           uuid PRIMARY KEY,
  description          text NOT NULL,
  evidence_failure_ids uuid[] NOT NULL,
  proposed_heuristic   jsonb,             -- regex / rule / threshold
  status               text CHECK (status IN ('proposed','shadow','active','retired')),
  precision_observed   numeric(3,2),
  promoted_at          timestamptz,
  retired_at           timestamptz
);

-- Three indexes that matter (design doc §06) — not thirty.
CREATE INDEX idx_heals_test_outcome ON heals (test_id, outcome, created_at);          -- repeated-fix detection
CREATE INDEX idx_class_bucket_conf  ON classifications (bucket, confidence, created_at); -- metrics dashboard
CREATE INDEX idx_strategies_score   ON locator_strategies (stability_score DESC) WHERE NOT demoted; -- healer ranking
