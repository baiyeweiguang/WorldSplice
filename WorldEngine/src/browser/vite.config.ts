import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { agentApi } from "./build/vite-host.ts";
import { gameRuntime } from "./build/game-runtime.ts";
import { browserDeps } from "./build/browser-deps.ts";

const browser = dirname(fileURLToPath(import.meta.url));
const engine = resolve(browser, "../..");

export default defineConfig({
  root: browser,
  cacheDir: process.env.WORLDSPLICE_VITE_CACHE,
  build: {
    outDir: resolve(engine, "dist"),
    emptyOutDir: true,
    rollupOptions: { input: [resolve(browser, "index.html"), resolve(browser, "gbuffer.html")] },
  },
  optimizeDeps:browserDeps,
  server: { fs: { allow: [engine] } },
  plugins: [agentApi(engine), gameRuntime()],
});
