import { createServer, type RequestListener, type Server } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { agentApi } from "./agent-api.ts";

export interface HostAdapter {
  base: string;
  httpServer: {
    address: Server["address"];
    once(event: "listening", listener: () => void): void;
    on(
      event: "upgrade",
      listener: (
        req: import("node:http").IncomingMessage,
        socket: import("node:stream").Duplex,
        head: Buffer,
      ) => void,
    ): void;
  } | null;
  use(base: string, handler: RequestListener): void;
  allowUpgrade?(req: import("node:http").IncomingMessage): boolean;
  reload(): void;
}
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".png": "image/png",
};
export async function productionHost(engine: string, secret: string, reload: () => void) {
  const dist = join(engine, "dist");
  const files = new Map(
    (await readdir(dist, { recursive: true, withFileTypes: true }))
      .filter((f) => f.isFile())
      .map((f) => {
        const path = join(f.parentPath, f.name);
        return [path.slice(dist.length).replaceAll("\\", "/"), path];
      }),
  );
  if (!files.has("/index.html")) throw Error("Missing built workspace");
  const api = agentApi(engine);
  let route: RequestListener, prefix: string;
  const server = createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "";
    // Pi callbacks are authenticated separately by the per-world token in agentApi.
    const callback =
      req.headers.authorization &&
      ((req.method === "POST" &&
        /^\/api\/worlds\/[\w-]+\/agent\/(query|patch|reset|physics|restart|status|create)$/.test(path)) ||
        (req.method === "PUT" && /^\/api\/worlds\/[\w-]+\/renderer\/prompt$/.test(path)));
    if (req.headers["x-worldsplice-desktop"] !== secret && !callback) {
      res.writeHead(403).end();
      return;
    }
    if (path === prefix || path.startsWith(prefix + "/")) {
      req.url = req.url!.slice(prefix.length) || "/";
      route(req, res);
      return;
    }
    const file = files.get(path === "/" ? "/index.html" : path);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    void readFile(file).then(
      (data) =>
        res
          .writeHead(200, {
            "Content-Type": mime[extname(file)] ?? "application/octet-stream",
            "X-Content-Type-Options": "nosniff",
          })
          .end(data),
      () => res.writeHead(500).end(),
    );
  });
  api.attach({
    base: "/",
    httpServer: server,
    use: (base, h) => {
      prefix = base;
      route = h;
    },
    reload,
    allowUpgrade(req) {
      const subscriber = /^\/api\/worlds\/[\w-]+\/gbuffer(?:\?|$)/.test(req.url ?? "") && !req.headers.origin;
      return (
        !!req.url?.startsWith("/api/worlds/") &&
        (subscriber || req.headers["x-worldsplice-desktop"] === secret)
      );
    },
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Missing host address");
  return {
    port: addr.port,
    busy: api.busy,
    async close() {
      server.close();
      await api.close();
      server.closeAllConnections();
    },
  };
}
