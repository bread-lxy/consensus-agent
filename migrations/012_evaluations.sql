BEGIN;
CREATE TABLE IF NOT EXISTS web_evaluation_suites (
  digest text PRIMARY KEY,
  payload bytea NOT NULL
);
CREATE TABLE IF NOT EXISTS web_evaluations (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  spec jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('queued','running','paused','completed','cancelled')),
  reason text NOT NULL DEFAULT '',
  cursor_index integer NOT NULL DEFAULT 0,
  requests integer NOT NULL DEFAULT 0 CHECK (requests BETWEEN 0 AND 200),
  created timestamptz NOT NULL DEFAULT now(),
  updated timestamptz NOT NULL DEFAULT now(),
  trial_day date,
  UNIQUE(owner_id,trial_day)
);
CREATE UNIQUE INDEX IF NOT EXISTS web_evaluations_active ON web_evaluations(owner_id) WHERE state IN ('queued','running');
CREATE INDEX IF NOT EXISTS web_evaluations_history ON web_evaluations(owner_id,created DESC);
CREATE INDEX IF NOT EXISTS web_evaluations_queue ON web_evaluations(updated) WHERE state='queued';
CREATE TABLE IF NOT EXISTS web_evaluation_attempts (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES web_evaluations ON DELETE CASCADE,
  step integer NOT NULL,
  role text NOT NULL,
  requests integer NOT NULL DEFAULT 0,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  cached_tokens integer NOT NULL DEFAULT 0,
  started timestamptz NOT NULL DEFAULT now(),
  finished timestamptz,
  success boolean
);
CREATE INDEX IF NOT EXISTS web_evaluation_usage ON web_evaluation_attempts(run_id);
CREATE TABLE IF NOT EXISTS web_evaluation_outputs (
  run_id uuid NOT NULL REFERENCES web_evaluations ON DELETE CASCADE,
  arm smallint NOT NULL CHECK (arm IN (0,1)),
  item text NOT NULL,
  answer bytea,
  object_key text,
  grade jsonb,
  PRIMARY KEY(run_id,arm,item),
  CHECK (num_nonnulls(answer,object_key,grade)=1)
);
CREATE TABLE IF NOT EXISTS web_evaluation_reviews (
  run_id uuid NOT NULL,
  arm smallint NOT NULL,
  item text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  reason text NOT NULL,
  grade jsonb NOT NULL,
  created timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(run_id,arm,item,revision),
  FOREIGN KEY(run_id,arm,item) REFERENCES web_evaluation_outputs ON DELETE CASCADE
);
COMMIT;
