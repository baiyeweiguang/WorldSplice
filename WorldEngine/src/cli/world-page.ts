import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import { createServer } from "vite";
import { readModel } from "../world/assets.ts";
import { serveGameRuntime } from "../browser/build/game-runtime.ts";
import { browserDeps } from "../browser/build/browser-deps.ts";
import { worldAssetRoot } from "./world-input.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const defaultCaptureBrowser = process.platform === "win32" ? "msedge" : "chromium";

/** The CLI serves the released asset bytes to the same isolated session used for online worlds. */
export async function withWorldPage<T>(worldId:string,path:string,channel:string,work:(page:Page)=>Promise<T>):Promise<T> {
  const assetRoot = await worldAssetRoot(path);
  await using cache = await mkdtempDisposable(join(tmpdir(), "worldsplice-capture-vite-"));
  const vite = await createServer({
    root: fileURLToPath(new URL("../browser/", import.meta.url)),
    cacheDir: cache.path,
    optimizeDeps: browserDeps,
    configFile: false,
    plugins: [{ name: "capture-assets", configureServer(server) {
      serveGameRuntime(server);
      server.middlewares.use("/api/worlds/" + worldId + "/assets", (req, res) => {
        const id = /^\/([a-z0-9_-]+)(?:@([a-f0-9]{64}))?$/.exec(req.url ?? "");
        if (!id) { res.writeHead(404).end(); return; }
        void readModel(assetRoot, id[1], id[2])
          .then(bytes => res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(bytes),
            () => res.writeHead(404).end());
      });
    } }],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null, open: false, fs: { allow: [root, cache.path] } },
  });
  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("Vite did not open a local capture port");

    const browser = await chromium.launch({
      channel,
      headless: true,
      ignoreDefaultArgs: ["--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage();
      page.on("pageerror", (error) => console.error(error.message));
      await page.goto(`http://127.0.0.1:${address.port}/?capture=1`);
      await page.waitForFunction(() => Boolean(window.worldCapture), undefined, { timeout: 30_000 });
      return await work(page);
    } finally { await browser.close(); }
  } finally { await vite.close(); }
}
