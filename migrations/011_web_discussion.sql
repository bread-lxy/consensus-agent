BEGIN;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS discussion jsonb;
ALTER TABLE web_requests ADD COLUMN IF NOT EXISTS discussion jsonb;
ALTER TABLE web_requests ADD COLUMN IF NOT EXISTS expected_version bigint CHECK(expected_version >= 0);
COMMIT;
