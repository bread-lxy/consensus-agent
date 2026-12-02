CREATE TABLE evolution_execution_clocks (
 run_id uuid NOT NULL REFERENCES evolution_runs(id) ON DELETE CASCADE,
 source_id text NOT NULL,
 elapsed_ms bigint NOT NULL CHECK(elapsed_ms >= 0),
 PRIMARY KEY(run_id,source_id)
);
