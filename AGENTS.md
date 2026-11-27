# Project instructions

Build a complete research agent on the official Codex App Server using the user's existing account. No model training. Follow docs/implementation-plan.md and preserve the user's Chinese writing preferences.

Keep source, business data, downloads, caches, browser files and application logs on D:. The existing official account databases and conversation history retain their supported location, documented in docs/runtime.md. Never move or delete the user's shared history. Never commit credentials, source corpora, runtime databases or executable binaries.

Use mature dependencies, typed domain interfaces, bounded external calls, durable state and meaningful tests. Consensus positions are grouped by proposition before actor identity. Preserve frozen records and historical evaluation versions. Never present software fixtures as research performance, or claim SOTA without a real comparison.

Record implementation and verification in task_state/progress.md. Parallel workers edit only their assigned files. Shared contracts and root manifests belong to the coordinating agent.
