BEGIN;

-- 与主分支账户格式一致；已有账户和登录令牌保持有效。
CREATE TABLE IF NOT EXISTS app_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text,
  normalized_username text UNIQUE,
  password_salt text NOT NULL,
  password_hash text NOT NULL,
  legacy boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_sessions (
  hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS app_sessions_expiry_idx ON app_sessions(expires_at);
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS title text NOT NULL DEFAULT '新研究';
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS web_sessions_list_idx ON web_sessions(owner_id, archived, updated_at DESC, session_id);
CREATE TABLE IF NOT EXISTS web_model_imports (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES app_users(id),
  legacy_id text NOT NULL,
  name text NOT NULL,
  draft jsonb,
  encrypted_key jsonb,
  issue text,
  imported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id, legacy_id)
);
COMMIT;
