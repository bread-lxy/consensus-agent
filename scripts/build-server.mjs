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
await build({
  absWorkingDir: dirname(
    fileURLToPath(new URL("../package.json", import.meta.url)),
  ),
  entryPoints: ["apps/server/src/index.ts"],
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
