import { providerLogins } from "../server/provider-login.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { piDirectory, userHome, modelEnvironment } from "../server/model-profile.ts";
import { folderError } from "../world/folder-name.ts";
import { app, BrowserWindow, Menu, ipcMain, dialog, shell, session } from "electron";
import { existsSync, mkdirSync, appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, delimiter, join, relative, resolve } from "node:path";
import { launch } from "./host-process.ts";
import { InvalidWorld, projectStore, type Project } from "./projects.ts";
import { pathToFileURL } from "node:url";

app.setName("WorldSplice");
const dev = !app.isPackaged;
const resources = dev ? resolve(__dirname, "../../..") : join(process.resourcesPath, "runtime");
const node = dev ? process.env.WORLDSPLICE_DEV_NODE! : join(resources, process.platform === "win32" ? "node.exe" : "node");
// Pi RPC starts node by name, including on the home page before the workspace host exists.
process.env.PATH = dirname(node) + delimiter + (process.env.PATH ?? "");
const legacy = app.getPath("userData");
const profile = userHome();
mkdirSync(profile, { recursive: true });
const log = join(profile, "desktop.log");
const startup = join(__dirname, "startup.html");
let main: BrowserWindow, monitor: BrowserWindow | undefined, host: ReturnType<typeof launch> | undefined;
let origin = "",
  secret = "",
  quitting = false,
  closed = false,
  recovering = false;
const page = join(__dirname, "projects.html");
const store = projectStore(profile, resources, legacy);
Object.assign(process.env, modelEnvironment());
let active: Project | undefined,
  switching = false;
function check(event: Electron.IpcMainInvokeEvent) {
  if (
    !main ||
    event.sender !== main.webContents ||
    event.senderFrame !== main.webContents.mainFrame ||
    event.senderFrame.url !== pathToFileURL(page).href
  )
    throw Error("Invalid project page");
}
ipcMain.handle("projects:list", (event) => {
  requirePage(event);
  const items = store.recent();
  const root = active && !active.pending ? active.path : undefined;
  return { items, dev, selected: root && items.find(item => !relative(root, item.root))?.id };
});
ipcMain.handle("projects:open", async (event, id: unknown) => {
  check(event);
  if (switching || quitting || host) return;
  switching = true;
  try {
    let data: Project | undefined;
    if (id === "folder") {
      const { filePaths } = await dialog.showOpenDialog(main, {
        title: "打开世界文件夹",
        properties: ["openDirectory"],
      });
      if (quitting || !filePaths[0]) return;
      check(event);
      data = store.folder(filePaths[0]);
    } else if (id === "sample") data = store.sample();
    else {
      const entry = store.recent().find((x) => x.id === id);
      if (entry) data = store.folder(entry.root);
    }
    if (!data) return "世界目录已移动，请重新选择。";
    active = data;
    await start();
  } catch (e) {
    appendFileSync(log, String(e) + "\n");
    if (e instanceof InvalidWorld) return e.message;
    return "无法打开这个文件夹，请检查路径和访问权限。";
  } finally {
    switching = false;
  }
});
ipcMain.handle("world:open-recent", async (event, id: unknown) => {
  requirePage(event);
  if (!host || !origin) throw Error("Invalid workspace");
  const entry = store.recent().find(item => item.id === id);
  if (!entry) return "最近世界记录已变化，请重新选择。";
  await projects(store.folder(entry.root));
});
ipcMain.handle("world:home", async (event, create) => {
  if (
    !origin ||
    event.sender !== main.webContents ||
    event.senderFrame !== main.webContents.mainFrame ||
    new URL(event.senderFrame.url).origin !== origin
  )
    throw Error("Invalid workspace");
  await projects();
});
function record(project?: Project) {
  if (!project || project.pending) return true;
  const path = project.path;
  if (!existsSync(path)) return true;
  try {
    store.remember(path);
    return true;
  } catch (e) {
    try {
      appendFileSync(log, String(e) + "\n");
    } catch {}
    void dialog.showMessageBox(main, {
      type: "warning",
      message: "最近世界记录未能保存",
      detail:
        "当前工作区仍然打开。请检查 " + join(profile, "recent-worlds.json") + " 的格式与写入权限后重试。",
      buttons: ["知道了"],
    });
    return false;
  }
}
let chosen: string | undefined;
function requirePage(event: Electron.IpcMainInvokeEvent) {
  if (!origin) return check(event);
  if (
    event.sender !== main.webContents ||
    event.senderFrame !== main.webContents.mainFrame ||
    new URL(event.senderFrame.url).origin !== origin
  )
    throw Error("Invalid workspace");
}
const logins = providerLogins(join(resources, "WorldEngine/src/server/provider-worker.ts"), node);
ipcMain.handle("models:login", (event, input: unknown) => {
  check(event);
  return logins.request(input);
});
ipcMain.handle("models:folder", (event) => {
  requirePage(event);
  return shell.openPath(piDirectory());
});
ipcMain.handle("models:card", async (event, choice?: unknown) => {
  check(event);
  const arg = JSON.stringify(choice);
  if (arg && arg.length > 4096) throw Error("Invalid model");
  const file = join(resources, "WorldEngine/src/server/model-command.ts");
  try {
    const { stdout } = await promisify(execFile)(node, [file, ...(arg ? [arg] : [])], {
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
      cwd: piDirectory(),
    });
    return JSON.parse(stdout.trim());
  } catch {
    throw Error("无法读取或切换模型，请检查 Pi 全局配置。");
  }
});
ipcMain.handle("folder:choose", async (event) => {
  requirePage(event);
  const { filePaths } = await dialog.showOpenDialog(main, {
    title: "选择存放位置",
    properties: ["openDirectory"],
  });
  if (!filePaths[0]) return {};
  requirePage(event);
  try {
    store.parent(filePaths[0]);
    chosen = filePaths[0];
    return { path: chosen };
  } catch (e) {
    return { error: e instanceof InvalidWorld ? e.message : "无法访问此位置。" };
  }
});
ipcMain.handle("folder:begin", async (event, parent: unknown, name: unknown) => {
  requirePage(event);
  if (switching || quitting || recovering) return "工作区正在切换，请稍后再试。";
  if (!chosen || chosen !== parent) return "请重新选择存放位置。";
  if (typeof name !== "string" || folderError(name)) return "文件夹名称无效。";
  const next = store.target(chosen, name);
  if (existsSync(next.path)) return "此位置已有同名文件或文件夹，请更改名称或位置。";
  if (origin) return projects(next);
  switching = true;
  active = next;
  try {
    await start();
  } finally {
    switching = false;
  }
});
async function projects(next?: Project) {
  if (!host || switching || quitting || recovering || !origin) return;
  switching = true;
  try {
    if (
      (await host.busy()) &&
      (
        await dialog.showMessageBox(main, {
          message: "切换世界会中断当前任务或推流。",
          buttons: ["继续工作", "切换世界"],
          cancelId: 0,
        })
      ).response === 0
    )
      return;
    if (quitting) return;
    if (!record(active)) return;
    origin = "";
    monitor?.destroy();
    await host.stop();
    host = undefined;
    active = next;
    if (!quitting) await start();
  } finally {
    switching = false;
  }
}
function focus(win?: BrowserWindow) {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}
function open(url: string) {
  const u = new URL(url);
  if (u.origin === origin && u.pathname === "/gbuffer.html") {
    if (!monitor) {
      monitor = window(false);
      monitor.on("closed", () => {
        monitor = undefined;
      });
    }
    void monitor.loadURL(url);
    focus(monitor);
  } else if (u.origin !== origin && ["http:", "https:"].includes(u.protocol)) void shell.openExternal(url);
}
function window(primary: boolean) {
  const win = new BrowserWindow({
    title: "WorldSplice",
    width: primary ? 1380 : 980,
    height: 850,
    backgroundColor: "#f8f8f7",
    icon: join(__dirname, "icon.png"),
    webPreferences: {
      preload: primary ? join(__dirname, "preload.cjs") : undefined,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (primary) {
    win.webContents.on("did-start-navigation", (event) => {
      if (event.isMainFrame && !event.isSameDocument) logins.close();
    });
    win.webContents.on("render-process-gone", logins.close);
    win.on("closed", logins.close);
  }
  win.setMenu(
    primary
      ? Menu.buildFromTemplate([
          {
            label: "工作区",
            submenu: [
              { label: "世界首页", accelerator: "Ctrl+Shift+O", click: () => void projects() },
              { label: "打开全局 Pi 配置目录", click: () => void shell.openPath(piDirectory()) },
              { label: "查看日志", click: () => shell.showItemInFolder(log) },
              { role: "quit", label: "退出" },
            ],
          },
          { role: "editMenu", label: "编辑" },
        ])
      : null,
  );
  if (primary)
    win.webContents.on("before-input-event", (event, input) => {
      if (
        input.type === "keyDown" &&
        input.control &&
        input.shift &&
        !input.alt &&
        !input.meta &&
        input.key.toLowerCase() === "o"
      ) {
        event.preventDefault();
        if (!input.isAutoRepeat) void projects();
      }
    });
  win.setAutoHideMenuBar(true);
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(({ url }) => {
    open(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (new URL(url).origin !== origin) {
      e.preventDefault();
      open(url);
    }
  });
  win.webContents.on("will-redirect", (e, url) => {
    if (new URL(url).origin !== origin) e.preventDefault();
  });
  return win;
}
async function recover(error: unknown) {
  if (quitting || recovering) return;
  recovering = true;
  origin = "";
  appendFileSync(log, new Date().toISOString() + " " + String(error) + "\n");
  monitor?.destroy();
  await host?.stop();
  host = undefined;
  while (!quitting) {
    const { response } = await dialog.showMessageBox(main, {
      type: "error",
      message: "世界工作区无法打开",
      detail: String(error),
      buttons: ["重试", "查看日志", "世界首页", "退出"],
      cancelId: 2,
    });
    if (response === 1) {
      shell.showItemInFolder(log);
      continue;
    }
    recovering = false;
    if (response === 2) active = undefined;
    if (response === 0 || response === 2) return void start();
    app.quit();
    return;
  }
}
async function start() {
  chosen = undefined;
  try {
    const project = active;
    const data = project?.data;
    if (!data) {
      await main.loadFile(page);
      return;
    }
    await main.loadFile(startup);
    if (quitting) return;
    mkdirSync(data, { recursive: true });
    secret = randomUUID();
    host = launch(
      node,
      resources,
      data,
      log,
      dev,
      secret,
      () => {
        main.reload();
        monitor?.reload();
      },
      () => void recover("本地服务意外退出"),
      project,
      (id) => {
        if (active === project && project.pending && basename(project.path) === id) {
          project.pending = false;
          record(project);
        }
      },
    );
    const port = await host.ready;
    if (quitting) return;
    origin = "http://127.0.0.1:" + port;
    await main.loadURL(origin);
    record(project);
  } catch (e) {
    void recover(e);
  }
}
async function quit() {
  if (quitting) return;
  quitting = true;
  if (await host?.busy()) {
    const { response } = await dialog.showMessageBox(main, {
      message: "退出会中断当前任务或推流。",
      buttons: ["继续工作", "退出"],
      cancelId: 0,
    });
    if (response === 0) {
      quitting = false;
      return;
    }
  }
  origin = "";
  await host?.stop();
  closed = true;
  app.quit();
}
if (process.platform === "win32" && process.argv.includes("--setup-sandbox")) {
  void app.whenReady().then(async () => {
    try {
      const cli = join(resources, "WorldAgent/pi/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js");
      await promisify(execFile)(node, [cli, "windows-install", "--skip-profile-grant"], { windowsHide: true });
      await dialog.showMessageBox({ type: "info", message: "WorldSplice 沙箱已配置。" });
      app.exit(0);
    } catch (error) {
      dialog.showErrorBox("沙箱配置失败", error instanceof Error ? error.message : String(error));
      app.exit(1);
    }
  });
} else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => focus(main));
  app.on("before-quit", (e) => {
    if (!closed && main) {
      e.preventDefault();
      void quit();
    }
  });
  void app.whenReady().then(() => {
    app.setAppUserModelId("org.worldsplice.engine");
    const s = session.defaultSession;
    s.setPermissionRequestHandler((_wc, permission, cb) =>
      cb(["clipboard-sanitized-write", "pointerLock", "fullscreen"].includes(permission)),
    );
    s.webRequest.onBeforeSendHeaders((d, cb) => {
      const headers = d.requestHeaders;
      for (const k of Object.keys(headers))
        if (k.toLowerCase() === "x-worldsplice-desktop") delete headers[k];
      if (
        !dev &&
        origin &&
        new URL(d.url).origin.replace(/^ws:/, "http:") === origin &&
        [main, monitor].some((w) => w && !w.isDestroyed() && d.webContentsId === w.webContents.id)
      )
        headers["X-WorldSplice-Desktop"] = secret;
      cb({ requestHeaders: headers });
    });
    if (process.env.WORLDSPLICE_WORLD_PATH) {
      active = store.folder(resolve(process.env.WORLDSPLICE_WORLD_PATH));
      if (process.env.WORLDSPLICE_DATA_HOME) active.data = resolve(process.env.WORLDSPLICE_DATA_HOME);
    }
    main = window(true);
    let unsubscribe: (() => void) | undefined;
    const report = (e: unknown) => console.warn("History watcher unavailable", e);
    function showsHistory() {
      if (main.isDestroyed()) return false;
      const url = main.webContents.getURL();
      return url === pathToFileURL(page).href || Boolean(origin && url && new URL(url).origin === origin);
    }
    try {
      unsubscribe = store.subscribe(() => {
        if (showsHistory()) main.webContents.send("projects:changed");
      }, report);
    } catch (error) {
      report(error);
    }
    main.on("closed", () => unsubscribe?.());
    main.on("close", (e) => {
      if (!closed) {
        e.preventDefault();
        void quit();
      }
    });
    void start();
  });
}
