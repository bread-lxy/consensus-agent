-- Add account ownership while keeping legacy rows available for migration.
ALTER TABLE research_tasks
  ADD COLUMN IF NOT EXISTS owner_id uuid REFERENCES app_users(id) ON DELETE CASCADE;

-- The account created from the pre-account settings record owns legacy tasks.
UPDATE research_tasks
SET owner_id = (SELECT id FROM app_users WHERE legacy = true ORDER BY created_at LIMIT 1)
WHERE owner_id IS NULL;

CREATE INDEX IF NOT EXISTS research_tasks_owner_idx
  ON research_tasks(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS model_providers(
  id text PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  name text NOT NULL,
  protocol text NOT NULL,
  base_url text NOT NULL,
  full_url boolean NOT NULL DEFAULT false,
  model_id text NOT NULL,
  display_name text NOT NULL,
  encrypted_api_key text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'verification_failed',
  capabilities jsonb NOT NULL,
  verified_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_providers_owner_idx
  ON model_providers(owner_id, updated_at DESC);
