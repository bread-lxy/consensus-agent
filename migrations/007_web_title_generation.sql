BEGIN;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS title_generated_at timestamptz;
-- 旧版本将体验模型的问题摘要标为完成。重新打开时生成一次真实标题；手动名称保持原样。
UPDATE web_sessions SET title_status='pending'
WHERE title_source='automatic' AND binding->>'source'='trial'
  AND title_status='ready' AND title_generated_at IS NULL;
COMMIT;
