BEGIN;
CREATE TABLE IF NOT EXISTS research_sessions (
  owner_id text NOT NULL, id text NOT NULL, lease_token uuid,
  settings jsonb NOT NULL, checkpoint jsonb, workspace jsonb, run jsonb,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(owner_id,id)
);
CREATE TABLE IF NOT EXISTS research_operations (
  owner_id text NOT NULL, session_id text NOT NULL, id text NOT NULL, record jsonb NOT NULL,
  PRIMARY KEY(owner_id,session_id,id),
  FOREIGN KEY(owner_id,session_id) REFERENCES research_sessions(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS research_approvals (
  owner_id text NOT NULL, session_id text NOT NULL, id uuid NOT NULL, record jsonb NOT NULL,
  PRIMARY KEY(owner_id,session_id,id),
  FOREIGN KEY(owner_id,session_id) REFERENCES research_sessions(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS research_audit (
  owner_id text NOT NULL, session_id text NOT NULL, id uuid NOT NULL, record jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(owner_id,session_id,id),
  FOREIGN KEY(owner_id,session_id) REFERENCES research_sessions(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS research_audit_session ON research_audit(owner_id,session_id,created_at);
CREATE TABLE IF NOT EXISTS research_user_preferences (owner_id text PRIMARY KEY, preferences jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS research_files (
  owner_id text NOT NULL, session_id text NOT NULL, id uuid NOT NULL,
  name text NOT NULL, media_type text NOT NULL, size bigint NOT NULL CHECK(size >= 0),
  sha256 text NOT NULL, object_key text NOT NULL UNIQUE,
  status text NOT NULL CHECK(status IN ('uploading','ready','deleting')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(owner_id,session_id,id),
  FOREIGN KEY(owner_id,session_id) REFERENCES research_sessions(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS research_files_updated ON research_files(updated_at);
COMMIT;
