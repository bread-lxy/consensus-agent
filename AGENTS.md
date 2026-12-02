# Project instructions

## Production deployment

The product runs entirely in the cloud and serves multiple users. Use the latest Render/Neon deployment and GitHub Pages frontend. Do not install Windows startup entries, start Docker Desktop automatically, or use a maintainer's computer as a production worker. Do not offer localhost links in the product. Local development and integration tests are explicit, temporary operations; preserve their data when stopping services. Cloud RSI execution requires a cloud sandbox adapter and must not be reported as working until that deployment is verified. Do not provision paid infrastructure without authorization.

The user explicitly authorized an account-scoped local Codex CLI connector on 2026-12-02. This optional outbound connector may execute that account's selected cloud research task while cloud persistence, ownership checks and review remain unchanged. Do not restore the removed local product stack or auto-start Docker. Keep connector credentials separate from the official Codex login.

Build a complete research agent on the official Codex App Server using the user's existing account. No model training. Follow docs/implementation-plan.md and preserve the user's Chinese writing preferences.

Keep source, business data, downloads, caches, browser files and application logs on D:. The existing official account databases and conversation history retain their supported location, documented in docs/runtime.md. Never move or delete the user's shared history. Never commit credentials, source corpora, runtime databases or executable binaries.

Use mature dependencies, typed domain interfaces, bounded external calls, durable state and meaningful tests. Consensus positions are grouped by proposition before actor identity. Preserve frozen records and historical evaluation versions. Never present software fixtures as research performance, or claim SOTA without a real comparison.

Record implementation and verification in task_state/progress.md. Parallel workers edit only their assigned files. Shared contracts and root manifests belong to the coordinating agent.
