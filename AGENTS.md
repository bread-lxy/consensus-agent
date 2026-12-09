# Project instructions

This branch contains only the Pi SDK foundation. Add agent behavior or product features only when explicitly requested.

Use Node.js 24, pnpm 11.25.0 and TypeScript ESM. Pin Pi SDK packages to 1.8.0. Use the installed dg-piagent skill as a guide; verify APIs against the installed 1.8.0 declarations because the skill targets 0.83.0.

Keep the official AgentSession API. Keep sessions and credentials in memory and resources explicit. Never commit credentials or load personal Pi configuration implicitly. The offline check must not make model requests.

Run pnpm typecheck, pnpm build and pnpm check for changes to the scaffold. Record meaningful verification in the change description. Preserve the user's concise Chinese writing preferences and explain key code simply.