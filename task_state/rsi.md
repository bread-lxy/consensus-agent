# Agent RSI release — 2026-12-02

## Scope

The user authorized merging and pushing the latest compatible implementation, updating the installed service and providing usage instructions. Real research/model experiments are explicitly excluded from this release verification. No model quota is used; no candidate is activated automatically.

## Workspace

- Feature worktree: D:/Projects/consensus-agent-rsi, codex/agent-rsi.
- Latest inspected main: 2da050444801b6680312f948bca547c7ab042022.
- Original dirty workspace and other active development workspaces remain untouched.
- Source, artifacts, container data, dependencies and verification records remain on D:.

## Implementation

Task and Meta programs have persistent shared revisions. Evolution uses PostgreSQL/pg-boss, frozen model/experience/taskset/evaluator bindings, cumulative budgets and isolated Docker execution. Human approval controls production activation; existing tasks retain their bound versions. Additive migrations 0005/0006 preserve existing research payloads. The six-dimensional report checks are named research quality evaluation.

## Verification

- Full release Vitest: 61 files, 605 tests passed, including real PostgreSQL and Docker transport.
- Python worker: 8 tests passed, including actual inherited Meta execution and host tool admission.
- Full typecheck, Biome error check, production and Pages builds passed.
- RSI browser: 17 checks, four viewport sizes; Pages unavailable-state/local-entry check passed at 390px.
- Original research UI browser regression: 84 checks passed at seven viewport sizes; no browser errors or unexpected requests.
- Production backup: D:/AgentData/consensus-agent/backups/consensus-2026-12-02T03-04-25.094Z.dump (4310627 bytes).
- Preserved-data snapshot: D:/AgentData/consensus-agent/rsi-verification/pre-switch-data.json (11 tasks, 680 entities; after the latest main deployment).
- Full regression JSON: D:/AgentData/consensus-agent/rsi-verification/release-tests.json.

The latest main interaction change was already deployed by its owning branch before the RSI service switch. Its historical-template migration is retained; data preservation is checked against the updated pre-switch snapshot.

## Parallel workspace isolation

Use a dedicated temporary PostgreSQL container and a unique preview port for release checks. Test suites use fixed test database names, so pointing multiple workspaces at one PostgreSQL server can cause conflicting schema cleanup. Production data must not be used as a test fixture. Verification container: consensus-rsi-release-db, loopback port 55439; previews: 4336/4337. Cleanup only these resources after verification.

## Deployment

- Public Pages keeps its existing cloud endpoint; it offers a local-workspace link when RSI execution is unavailable.
- Local RSI URL: http://127.0.0.1:4311/evolution.
- Existing Windows sign-in startup will be updated to the latest merged source after checks.
- Before switching, confirm no active research, retain the database backup and stop only the verified old application supervisor/process chain.
- After switching, verify health/queue/evolution APIs, original payload hashes, startup target and zero active candidate revisions. Record actual release SHA and results under rsi-verification/release-verification.json.

## Research evidence

Earlier official HyperAgents Task → Meta → child reproduction used 10 calls / 332839 CLI tokens; parent and child scored 0/1. Official generate_loop completed one candidate attempt using 12 calls / 390840 tokens; empty patch, valid_parent=false. These historical records are separate from this no-model release verification.

No capability improvement is claimed. Meta evaluation is a development diagnostic. Real domain comparisons, independent Meta transfer evaluation and RRSI/GEPA/ACE official domain comparisons remain research work outside this release's acceptance scope. Details are in docs/rsi-research.md, docs/rsi-reproduction.md and docs/rsi-implementation.md.
