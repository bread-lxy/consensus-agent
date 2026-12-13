BEGIN;
ALTER TABLE web_requests ADD COLUMN IF NOT EXISTS next_request_id uuid;
ALTER TABLE web_requests ADD COLUMN IF NOT EXISTS notices jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS web_requests_latest ON web_requests(owner_id,session_id,created_at DESC,request_id DESC);
COMMIT;
