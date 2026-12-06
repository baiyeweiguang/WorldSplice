import { fork, execFile } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { dirname, join, delimiter } from "node:path";

export function launch(
  node: string,
  resources: string,
  data: string,
  log: string,
  dev: boolean,
  secret: string,
  reload: () => void,
  failed: () => void,
  project: import("./projects.ts").Project,
  created: (id: string) => void,
) {
  const engine = join(resources, "WorldEngine");
  const fd = openSync(log, "a");
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toLowerCase() === "path") delete env[name];
  const child = (() => {
    try {
      return fork(join(engine, "src/server/main.ts"), [], {
        execPath: node,
        execArgv: [],
        cwd: engine,
        stdio: ["ignore", fd, fd, "ipc"],
        windowsHide: true,
        detached: process.platform === "linux",
        env: {
          ...env,
          PATH: dirname(node) + delimiter + process.env.PATH,
          WORLDSPLICE_DATA_HOME: data,
          WORLDSPLICE_WORLD_PARENT: project.parent,
          WORLDSPLICE_WORLD_ID: project.world,
          WORLDSPLICE_FOLDER_NAME: project.folderName || "",
          WORLDSPLICE_RESOURCES: resources,
          WORLDSPLICE_VITE_CACHE: join(data, "harness-data", "vite-cache"),
        },
      } as import("node:child_process").ForkOptions);
    } finally {
      closeSync(fd);
    }
  })();
  let ready = false,
    stopping = false,
    ended = false;
  const boot = Promise.withResolvers<number>(),
    exit = Promise.withResolvers<void>();
  let check: ((busy: boolean) => void) | undefined;
  const timeout = setTimeout(() => boot.reject(Error("工作区启动超时")), 45000);
  child.on("message", (m: { type: string; port: number; busy: boolean }) => {
    if (m.type === "ready" && Number.isInteger(m.port) && m.port > 0 && m.port <= 65535) {
      ready = true;
      clearTimeout(timeout);
      boot.resolve(m.port);
    }
    if (m.type === "busy") check?.(m.busy);
    if (
      m.type === "created" &&
      "id" in m &&
      typeof m.id === "string" &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/.test(m.id)
    )
      created(m.id);
    if (m.type === "reload") reload();
  });
  child.on("error", (e) => boot.reject(e));
  child.on("close", () => {
    ended = true;
    clearTimeout(timeout);
    boot.reject(Error("工作区服务已退出"));
    exit.resolve();
    if (ready && !stopping) failed();
  });
  child.send({ type: "start", secret, dev });
  return {
    ready: boot.promise,
    busy: () =>
      new Promise<boolean>((resolve) => {
        if (!child.connected || !ready) return resolve(false);
        const timer = setTimeout(() => resolve(true), 1800);
        check = (b) => {
          clearTimeout(timer);
          resolve(b);
        };
        child.send({ type: "busy" });
      }),
    async stop() {
      stopping = true;
      if (ended) return;
      if (child.connected) child.send({ type: "shutdown" });
      const timer = setTimeout(() => {
        if (!child.pid || ended) return;
        if (process.platform === "linux") {
          try { process.kill(-child.pid, "SIGKILL"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
        } else {
          execFile(
            join(process.env.SystemRoot!, "System32/taskkill.exe"),
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true },
            () => child.kill(),
          );
        }
      }, 7000);
      await exit.promise;
      clearTimeout(timer);
    },
  };
}
