BEGIN;
CREATE TABLE IF NOT EXISTS web_research_tool_settings (
  owner_id uuid PRIMARY KEY,
  settings jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
