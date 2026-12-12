BEGIN;
CREATE TABLE IF NOT EXISTS web_sessions (
  owner_id text NOT NULL, session_id text NOT NULL, binding jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id, session_id),
  FOREIGN KEY(owner_id, session_id) REFERENCES research_sessions(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS web_requests (
  owner_id text NOT NULL, session_id text NOT NULL, request_id uuid NOT NULL,
  fingerprint text NOT NULL, kind text NOT NULL CHECK(kind IN ('chat','resume','compact')),
  status text NOT NULL CHECK(status IN ('active','completed','failed','cancelled','interrupted')),
  run jsonb, error jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,session_id,request_id),
  FOREIGN KEY(owner_id,session_id) REFERENCES web_sessions(owner_id,session_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS web_requests_one_active ON web_requests(owner_id,session_id) WHERE status='active';
COMMIT;
