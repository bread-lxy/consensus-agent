import { execFileSync } from "node:child_process";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => {
  const pages = mode === "pages" || process.env.VITE_DEPLOYMENT === "pages";
  return {
    plugins: [
      react(),
      {
        name: "research-example",
        async writeBundle(options) {
          if (!options.dir) return;
          let commit = process.env.GITHUB_SHA;
          if (!commit) {
            try {
              commit = execFileSync("git", ["rev-parse", "HEAD"], {
                encoding: "utf8",
                windowsHide: true,
              }).trim();
            } catch {
              commit = "unknown";
            }
          }
          await writeFile(
            join(options.dir, "release.json"),
            JSON.stringify({
              commit,
              researchVersion: 2,
              builtAt: new Date().toISOString(),
            }),
          );
          await mkdir(join(options.dir, "report-demo"), { recursive: true });
          await cp(
            fileURLToPath(
              new URL("../../hackathon/report-demo", import.meta.url),
            ),
            join(options.dir, "report-demo"),
            { recursive: true },
          );
        },
      },
    ],
    base: process.env.VITE_BASE_PATH ?? (pages ? "/consensus-agent-web/" : "/"),
    define:
      mode === "test"
        ? {}
        : {
            "import.meta.env.VITE_DEPLOYMENT": JSON.stringify(
              pages ? "pages" : "local",
            ),
          },
    cacheDir:
      platform() === "win32"
        ? "D:/AgentData/consensus-agent/cache/vite-web"
        : join(tmpdir(), "consensus-agent", "vite-web"),
    server: {
      host: "localhost",
      port: 4310,
      strictPort: true,
      proxy: {
        "/api": { target: "http://localhost:4311", changeOrigin: false },
      },
    },
    preview: { host: "localhost", port: 4310, strictPort: true },
    build: {
      outDir: "dist",
      sourcemap: !pages,
      rollupOptions: {
        output: {
          manualChunks: {
            markdown: ["react-markdown", "remark-gfm", "unist-util-visit"],
            interface: [
              "react",
              "react-dom/client",
              "react-router-dom",
              "@radix-ui/react-dialog",
              "@radix-ui/react-tabs",
              "@tanstack/react-query",
              "lucide-react",
              "sonner",
            ],
          },
        },
      },
    },
    test: {
      environment: "jsdom",
      setupFiles: ["./src/test/setup.ts"],
      include: ["src/**/*.test.{ts,tsx}"],
      restoreMocks: true,
    },
  };
});
