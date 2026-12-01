# RSI implementation — 2026-12-02

## Objective

Implement the approved fixed-model Task + Meta agent recursive self-improvement system; manual production promotion; noncommercial; existing quota only.

## Baseline and preservation

- Isolated worktree D:/Projects/consensus-agent-rsi, branch codex/agent-rsi.
- Latest origin/main a1e58a3c0ef7609ae72250c8ddb094f9cf1f97a3 includes the architecture branch's completed model/search/session changes.
- Original D:/Projects/consensus-agent dirty worktree is untouched.
- Baseline migration latest: 0004_figure_images.

## Verification requirements

- Official HyperAgents checkout, fixed commit, real functional reproduction before adaptation; different model transport is reported explicitly.
- Real PostgreSQL migrations and account isolation; frozen model/agent binding; budget persistence; job recovery; candidate sandbox; approval/rollback.
- Real model outcomes kept separate from deterministic software tests. No SOTA claim from fixtures.
- No additional model payment or automatic recharge.

## Ownership

- Root: shared contracts, persistence, model/engine integration, HTTP lifecycle, final checks.
- rsi_code_audit: evolution service, evaluation, experience, their tests.
- rsi_research: official reproduction, isolated Python worker and documentation.
- rsi_systems: web feature, terminology, research/usage documentation.

## Current status

Software implementation and final verification complete. Core commit 28acabb; web commit 552d186. New contracts, additive migrations 0005/0006, account-scoped durable service, isolated worker, actual runtime injection, API and UI are implemented. Manual activation, fixed model binding, host budget admission, monotonic elapsed accounting and rollback verified. Original main unchanged.

## Research verification

- Pinned official Task → Meta → child executed: 10 calls, 332839 CLI tokens, parent/child score 0/1.
- Official generate_loop executed one candidate attempt: 12 calls, 390840 tokens, exit 0, empty patch and valid_parent=false. No capability gain claim.
- Domain experiments are blocked by absent model/search API configuration (read-only DB counts both zero). User asked asynchronously about existing quota. No automatic provider switch or recharge.
- RRSI/GEPA/ACE remain external research comparisons; official domain adapters and actual comparisons not implemented. Four internal ablations are functional and not claimed as those methods.
- Meta comparison is development diagnostic, not independent transfer evidence.

## Verification

- Final full Vitest with D: TEMP and real Docker enabled: 60 files, 589/589 pass.
- Follow-up frozen-experience and taskset consistency fix: 13/13 relevant regression tests and server typecheck pass.
- Python worker: 8/8 pass including real Docker inheritance/tool admission.
- Full TypeScript, Biome error check, production build pass; Pages build pass.
- Compiled real server smoke against consensus_rsi_smoke DB: queue ready, API200, missing-search start422, static UI200, zero model calls. Process exited after verification.
- Browser 17 checks at four widths passed; 19 new frontend interaction/API tests passed.

## Disk and shared services

- Docker was restored after D: filled; only own redundant pnpm cache and temporary reproduction artifacts were removed. Existing db, eval-studio and n8n containers running.
- Dependencies use existing D:/AgentData/consensus-agent/cache/pnpm. Do not create a second store.
- D free around 241 MiB; no large install/build/image downloads. Preserve originals/logs at D:/AgentData/consensus-agent/rsi-reproduction.

## Remaining research acceptance

- Configure existing model/search API quota in the account before real industry experiments. The user question is pending; no credentials are requested in chat.
- Run the four actual domain comparisons and independent meta transfer experiments with bounded budgets. The current Meta comparison is development-only.
- Reproduce/adapt official RRSI, GEPA and ACE separately before reporting their scores.
- Publish/merge the reviewed application branch through the existing release process. Do not overwrite the dirty original worktree or auto-activate an Agent candidate.

## Delivery

Source branch: codex/agent-rsi. Core commit: 28acabb. Web commit: 552d186. Research report, official reproduction, implementation acceptance and usage guide are in docs/rsi-*.md. Main remains a1e58a3; the current production service has not been replaced by this branch.
