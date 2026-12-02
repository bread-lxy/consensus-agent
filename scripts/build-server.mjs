import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(
  dirname(fileURLToPath(new URL("../package.json", import.meta.url))),
);

import { copyFile, cp, mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";

const manifest = JSON.parse(
  await readFile(
    new URL("../apps/server/package.json", import.meta.url),
    "utf8",
  ),
);
let release = process.env.GITHUB_SHA ?? process.env.RENDER_GIT_COMMIT;
if (!release) {
  try {
    release = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  } catch {
    release = "unknown";
  }
}
await build({
  define: { "process.env.BUILD_GIT_COMMIT": JSON.stringify(release) },
  absWorkingDir: dirname(
    fileURLToPath(new URL("../package.json", import.meta.url)),
  ),
  entryPoints: {
    index: "apps/server/src/index.ts",
    "codex-connector": "apps/server/src/codex-connector/cli.ts",
  },
  outdir: "apps/server/dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  external: Object.keys(manifest.dependencies).filter(
    (name) => name !== "@consensus/contracts",
  ),
});
await mkdir("apps/server/dist", { recursive: true });
await copyFile(
  "apps/server/src/sources/parse-worker.mjs",
  "apps/server/dist/parse-worker.mjs",
);

await cp("apps/server/src/db/migrations", "apps/server/dist/migrations", {
  recursive: true,
});

await copyFile(
  "apps/server/src/sources/docling-worker.py",
  "apps/server/dist/docling-worker.py",
);

await cp("experiments/hyperagents/seed", "apps/server/dist/hyperagents/seed", {
  recursive: true,
});
await copyFile(
  "experiments/hyperagents/upstream.json",
  "apps/server/dist/hyperagents/upstream.json",
);

await copyFile(
  "experiments/hyperagents/LICENSE.hyperagents.md",
  "apps/server/dist/hyperagents/LICENSE.hyperagents.md",
);
