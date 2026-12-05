import type { Plugin } from "vite";
import { agentApi as createHost } from "../../server/agent-api.ts";
import { serveGameRuntime } from "./game-runtime.ts";
export function agentApi(...args: Parameters<typeof createHost>): Plugin {
  let host: ReturnType<typeof createHost> | undefined;
  return {
    name: "world-agent-api",
    apply: "serve",
    configureServer(server) {
      serveGameRuntime(server);
      host = createHost(...args);
      host.attach({
        httpServer: server.httpServer,
        base: server.config.base,
        use: (base, handler) => server.middlewares.use(base, handler),
        reload: () => server.ws.send({ type: "full-reload" }),
      });
    },
    api: { busy: () => host?.busy() },
    closeBundle: () => host?.close(),
  };
}
