BEGIN;

CREATE TABLE IF NOT EXISTS model_connections (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('builtin', 'custom')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  provider_id text NOT NULL,
  model_id text NOT NULL,
  api text NOT NULL CHECK (api IN ('openai-completions', 'openai-responses', 'anthropic-messages')),
  base_url text NOT NULL,
  full_url boolean NOT NULL DEFAULT false,
  profile jsonb NOT NULL,
  encrypted_key jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (owner_id, id)
);
CREATE INDEX IF NOT EXISTS model_connections_owner_idx ON model_connections(owner_id);

CREATE TABLE IF NOT EXISTS model_preferences (
  owner_id uuid PRIMARY KEY,
  default_connection_id uuid,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (owner_id, default_connection_id)
    REFERENCES model_connections(owner_id, id)
);

CREATE TABLE IF NOT EXISTS trial_requests (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS trial_requests_time_idx ON trial_requests(requested_at);

COMMIT;
