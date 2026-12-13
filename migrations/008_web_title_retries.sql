BEGIN;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS title_attempts integer NOT NULL DEFAULT 0 CHECK (title_attempts BETWEEN 0 AND 3);
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS title_next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp();
CREATE INDEX IF NOT EXISTS web_titles_due ON web_sessions(title_next_attempt_at)
  WHERE title_source='automatic' AND title_status='pending';
COMMIT;
