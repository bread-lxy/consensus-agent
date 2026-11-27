import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  cacheDir:
    platform() === "win32"
      ? "D:/AgentData/consensus-agent/cache/vite-web"
      : join(tmpdir(), "consensus-agent", "vite-web"),
  server: {
    host: "localhost",
    port: 4310,
    strictPort: true,
    proxy: { "/api": { target: "http://localhost:4311", changeOrigin: false } },
  },
  preview: { host: "localhost", port: 4310, strictPort: true },
  build: {
    outDir: "dist",
    sourcemap: true,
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
});
