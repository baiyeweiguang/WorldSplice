import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { agentApi } from "./server/agent-api.ts";
import { gameRuntime } from "./server/game-runtime.ts";
import { browserDeps } from "./server/browser-deps.ts";

const browser = dirname(fileURLToPath(import.meta.url));
const engine = resolve(browser, "../..");

export default defineConfig({
  root: browser,
  build: {
    outDir: resolve(engine, "dist"),
    emptyOutDir: true,
    rollupOptions: { input: [resolve(browser, "index.html"), resolve(browser, "gbuffer.html")] },
  },
  optimizeDeps:browserDeps,
  server: { fs: { allow: [engine] } },
  plugins: [agentApi(engine), gameRuntime()],
});
