import { app as devApp, executable, runtime as bundledRuntime } from "../scripts/desktop-paths.mjs";
// Run explicitly after desktop:pack. Uses a disposable world library.
import assert from "node:assert/strict";
import { mkdtempDisposable, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { _electron } from "playwright-core";
await using temp = await mkdtempDisposable(join(tmpdir(), "worldsplice-desktop-"));
const dev = process.argv.includes("--dev");
const exe = dev ? resolve("node_modules/electron/dist", process.platform === "win32" ? "electron.exe" : "electron") : executable,
  runtime = dev ? resolve("..") : bundledRuntime;
const world = join(temp.path, "worlds", "sample");
await mkdir(world, { recursive: true });
const { seedGame } = await import(pathToFileURL(join(runtime, "WorldEngine/src/cli/seed-game.ts")));
const state = await seedGame(world, {
  ...JSON.parse(await readFile("examples/world-seed.json")),
  worldId: "sample",
});
await writeFile(join(world, "state.json"), JSON.stringify(state));
await writeFile(join(world, "WORLD.md"), "# Desktop sample");
const args = [...(dev ? [devApp] : []), "--user-data-dir=" + join(temp.path, "profile")],
  env = {
    ...process.env,
    WORLDSPLICE_DEV_NODE: process.execPath,
    ...(process.env.DESKTOP_TEST_MODEL || process.env.DESKTOP_TEST_CREATE
      ? {}
      : { WORLDSPLICE_HOME: join(temp.path, ".worldsplice") }),
    WORLDSPLICE_DATA_HOME: temp.path,
    WORLDSPLICE_WORLD_PATH: world,
  };
for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
env.PATH = process.platform === "win32" ? process.env.SystemRoot + "\\System32;" + process.env.SystemRoot : "/usr/bin:/bin";
const app = await _electron.launch({ executablePath: exe, args, env, cwd: temp.path });
const child = app.process();
try {
  const page = await app.firstWindow();
  page.on("pageerror", (e) => console.error(e));
  await page.waitForURL("http://127.0.0.1:*/**");
  const url = page.url();
  if (!dev) assert.equal((await fetch(new URL("/api/worlds", url))).status, 403);
  await page.waitForFunction(
    () =>
      !document.querySelector("#play")?.disabled &&
      document.querySelector("#current-world")?.value === "sample",
  );
  console.log("legacy world loaded", url);
  const second = spawn(exe, args, { env, cwd: temp.path });
  assert.equal((await once(second, "exit", { signal: AbortSignal.timeout(12000) }))[0], 0);
  assert.equal(app.windows().length, 1);
  if (process.env.DESKTOP_TEST_MODEL) {
    await page.locator("#agent-input").fill("请只回复 DESKTOP_READY，不修改文件。");
    await page.locator("#agent-send").click();
    await page.getByText("DESKTOP_READY", { exact: true }).first().waitFor({ timeout: 180000 });
    console.log("Pi replied");
  }
  const popup = app.waitForEvent("window");
  await page.locator("#view-stream").click();
  const viewer = await popup;
  await viewer.locator("#gbuffer-connect").click();
  await page.locator("#play").click();
  await viewer.locator("#gbuffer-frame").waitFor({ state: "visible" });
  console.log("monitor", await viewer.locator("#gbuffer-frame").innerText());
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0 });
  });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => !w.webContents.getURL().includes("gbuffer"))
      .close(),
  );
  await page.waitForTimeout(450);
  assert.ok(!page.isClosed());
  await page.locator("#play").click();
  await viewer.close();
  await page.locator("#agent-toggle").click();
  await page.locator("#agent-terminal .xterm").waitFor();
  await page.waitForFunction(
    () => document.querySelector("#terminal-status").textContent === "Pi 终端已连接",
    undefined,
    { timeout: 200000 },
  );
  console.log("terminal", await page.locator("#terminal-status").innerText());
  if (process.env.DESKTOP_TEST_CREATE) {
    await page.locator("#agent-toggle").click();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ filePaths: [path] });
    }, temp.path);
    await page.locator("#new-world").click();
    await page.locator("#wf-name").fill("desktop-link");
    await page.locator("#wf-location").click();
    await page.locator("#world-folder button[type=submit]").click();
    await page
      .locator("#world-description")
      .fill(
        "desktop-link。请参考 https://threejs.org/manual/pages/voxel-geometry.html 的最后一个编辑器，确认后仅写设计稿。",
      );
    const response = page.waitForResponse(
      (r) => r.url().endsWith("/api/worlds") && r.request().method() === "POST",
      { timeout: 200000 },
    );
    await page.locator("#create-submit").click();
    const res = await response;
    const data = await res.json();
    assert.ok(res.ok(), JSON.stringify(data));
    console.log("created", data.id);
    await page.locator('input[value="确认按此方案继续"]').check({ timeout: 140000 });
    const doc = join(temp.path, data.id, "WORLD.md");
    const draft = await page.locator("#agent-question-text").textContent();
    await page.locator("#agent-send").click();
    for (let i = 0; i < 80 && !(await readFile(doc, "utf8")).startsWith(draft); i++)
      await page.waitForTimeout(500);
    assert.ok((await readFile(doc, "utf8")).startsWith(draft));
    console.log("saved confirmed design");
  }
  const ended = once(child, "exit", { signal: AbortSignal.timeout(18000) });
  await app.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1 });
    setTimeout(() => app.quit(), 50);
  });
  await ended;
  await assert.rejects(fetch(url));
  console.log("single instance, quit and port cleanup passed");
} catch (error) {
  console.error(await readFile(join(temp.path, "profile/desktop.log"), "utf8").catch(() => ""));
  throw error;
} finally {
  if (child.exitCode === null) {
    await app
      .evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 1 });
      })
      .catch(() => {});
    await app.close().catch(() => {});
  }
}
