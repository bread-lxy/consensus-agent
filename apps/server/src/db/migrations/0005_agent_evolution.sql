CREATE TABLE agent_revisions(
 id uuid PRIMARY KEY,
 owner_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,owner_id)
);
CREATE INDEX agent_revisions_owner_idx ON agent_revisions(owner_id,created_at DESC);
CREATE TABLE evolution_runs(
 id uuid PRIMARY KEY,
 owner_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
 status text NOT NULL,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,owner_id)
);
CREATE INDEX evolution_runs_owner_idx ON evolution_runs(owner_id,created_at DESC);
CREATE INDEX evolution_runs_status_idx ON evolution_runs(status);
CREATE TABLE evolution_active_revisions(
 owner_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
 revision_id uuid NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(revision_id,owner_id) REFERENCES agent_revisions(id,owner_id)
);
CREATE TABLE improvement_experiences(
 id uuid PRIMARY KEY,
 owner_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
 task_id uuid REFERENCES research_tasks(id) ON DELETE SET NULL,
 fingerprint text NOT NULL,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,fingerprint)
);
CREATE INDEX improvement_experiences_owner_idx ON improvement_experiences(owner_id,created_at DESC);
CREATE TABLE evolution_confirmations(
 owner_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
 taskset_version text NOT NULL,
 run_id uuid NOT NULL,
 PRIMARY KEY(owner_id,taskset_version),
 FOREIGN KEY(run_id,owner_id) REFERENCES evolution_runs(id,owner_id)
);
CREATE TABLE evolution_usage_receipts(
 run_id uuid NOT NULL REFERENCES evolution_runs(id) ON DELETE CASCADE,
 request_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(run_id,request_id)
);
