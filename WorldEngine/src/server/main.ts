import { join, resolve } from "node:path";
import { productionHost } from "./host.ts";
const engine = resolve(import.meta.dirname, "../..");
async function development() {
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: join(engine, "src/browser/vite.config.ts"),
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  const addr = server.httpServer?.address();
  if (!addr || typeof addr === "string") throw Error("No development server");
  return {
    port: addr.port,
    close: () => server.close(),
    busy: () => server.config.plugins.find((p) => p.name === "world-agent-api")?.api.busy(),
  };
}
let started: ReturnType<typeof productionHost> | undefined,
  closing = false;
async function close() {
  if (closing) return;
  closing = true;
  try {
    await (await started)?.close();
  } finally {
    process.exit();
  }
}
process.on("disconnect", close);
process.on("message", async (m: { type: string; secret: string; dev: boolean }) => {
  if (m.type === "shutdown") return close();
  if (m.type === "busy") {
    process.send?.({ type: "busy", busy: (await started)?.busy() });
    return;
  }
  if (m.type !== "start" || !m.secret || started || closing) return;
  started = m.dev
    ? development()
    : productionHost(engine, m.secret, () => process.send?.({ type: "reload" }));
  const { port } = await started;
  if (!closing) process.send?.({ type: "ready", port });
});
