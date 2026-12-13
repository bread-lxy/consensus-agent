BEGIN;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS inputs jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS parent_session_id text;
COMMIT;
