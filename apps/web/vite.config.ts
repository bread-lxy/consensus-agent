import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig(({ mode }) => ({
  plugins: [react(), { name: "release-manifest", generateBundle() { this.emitFile({ type: "asset", fileName: "release.json", source: JSON.stringify({ commit: process.env.GITHUB_SHA ?? "development", protocolVersion: 1, engine: "pi", builtAt: new Date().toISOString() }) }); } }],
  base: mode === "pages" ? process.env.VITE_BASE_PATH ?? "/consensus-agent/" : "/",
  server: { host: "127.0.0.1", port: 4310, proxy: { "/api": "http://127.0.0.1:3001" } },
  build: { outDir: "dist" },
}));
