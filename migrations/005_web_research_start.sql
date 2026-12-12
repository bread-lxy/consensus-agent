BEGIN;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS creation_request_id uuid;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS creation_fingerprint text;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS initial_question text;
-- 已有名称按用户名称保留；只有之后明确创建的自动标题才允许后台更新。
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS title_source text NOT NULL DEFAULT 'manual';
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS title_status text NOT NULL DEFAULT 'ready';
CREATE UNIQUE INDEX IF NOT EXISTS web_sessions_creation_request ON web_sessions(owner_id,creation_request_id)
  WHERE creation_request_id IS NOT NULL;
COMMIT;
