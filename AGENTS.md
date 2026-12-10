# Project instructions

This branch contains the Pi SDK foundation and the model configuration module. Add other product features only when explicitly requested.

Use Node.js 24, pnpm 11.25.0 and TypeScript ESM. Pin Pi SDK packages to 1.8.0. Use the installed dg-piagent skill as a guide; verify APIs against the installed 1.8.0 declarations because the skill targets 0.83.0.

Keep the official AgentSession API. Sessions, settings, runtime credentials and resource instances are isolated in memory. The model module persists user configuration and AES-256-GCM encrypted credentials in PostgreSQL. Never commit credentials or load personal Pi configuration implicitly. User identity must come from the authenticated application caller; this module does not implement authentication.

All model HTTP traffic, including verification, retries and compaction, must use the guarded fetch implementation. Do not modify process-wide fetch, provider registries or environment to configure individual users. Test-only network injection must never be exposed in user input.

Run pnpm typecheck, pnpm build, pnpm check and pnpm test for changes. Run pnpm test:db against an independent TEST_DATABASE_URL for database or model-service changes. Test database names must end with _test; tests create and remove their own schema. The offline check and automated tests must not call real models.

Record meaningful verification in the change description. Preserve the user's concise Chinese writing preferences and explain key code through short comments and configuration tables.
