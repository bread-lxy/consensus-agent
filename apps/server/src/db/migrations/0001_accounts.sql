CREATE TABLE app_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text,
  normalized_username text UNIQUE,
  password_salt text NOT NULL,
  password_hash text NOT NULL,
  legacy boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app_users (password_salt, password_hash, legacy)
SELECT value->>'salt', value->>'hash', true FROM app_settings WHERE key = 'owner';
ALTER TABLE app_sessions ADD COLUMN user_id uuid REFERENCES app_users(id) ON DELETE CASCADE;
UPDATE app_sessions SET user_id = (SELECT id FROM app_users WHERE legacy = true);
DELETE FROM app_sessions WHERE user_id IS NULL;
ALTER TABLE app_sessions ALTER COLUMN user_id SET NOT NULL;
CREATE INDEX sessions_user_idx ON app_sessions(user_id);
