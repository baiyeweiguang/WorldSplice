import { modelFixture } from "./helpers/model-fixture.mjs";
import { existsSync } from "node:fs";
// Exercise the packaged home with an isolated profile. Stub only the OS folder chooser.
import assert from "node:assert/strict";
import { mkdtempDisposable, mkdir, cp, rename, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { _electron } from "playwright-core";
import { executable, runtime } from "../scripts/desktop-paths.mjs";
await using dir = await mkdtempDisposable(join(tmpdir(), "worldsplice-home-"));
const profile = join(dir.path, "profile"),
  folder = join(dir.path, "Studio");
await mkdir(profile);
await cp(join(runtime, "sample"), join(folder, "worlds", "falling-ball"), { recursive: true });
await mkdir(join(folder, "harness-data"));
await writeFile(
  join(folder, "harness-data/world-library.json"),
  JSON.stringify({ root: join(folder, "worlds") }),
);
const user = join(dir.path, ".worldsplice");
const env = { ...process.env, WORLDSPLICE_HOME: user };
delete env.WORLDSPLICE_DATA_HOME;
delete env.PI_CODING_AGENT_DIR;
const pi = await modelFixture(user);
async function switchModel(page, desired) {
  await page.getByRole("button", { name: "更换模型" }).click();
  const card = page.locator("#model-card");
  await card.locator(".mc-option").first().waitFor();
  if (process.env.DESKTOP_SCREENSHOTS)
    await card.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, "model-test.png") });
  await card.getByRole("textbox").fill(desired);
  await card.locator(".mc-option").filter({ hasText: desired }).click();
  await card.locator(".mc-apply").click();
  await card.waitFor({ state: "hidden" });
  const config = JSON.parse(await readFile(join(pi, "settings.json"), "utf8"));
  assert.equal(config.defaultModel, desired);
  assert.equal(config.defaultProvider, desired === "model-b" ? "workshop" : "studio");
}
async function launch(test) {
  const app = await _electron.launch({
    executablePath: executable,
    args: ["--user-data-dir=" + profile],
    env,
    cwd: dir.path,
  });
  const proc = app.process();
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath("userData")), profile);
    const page = await app.firstWindow();
    await page.getByRole("heading", { name: "打开一个世界" }).waitFor();
    const workspace = async () => {
      await page.waitForURL("http://127.0.0.1:*/**");
      await page.waitForFunction(() => document.querySelector("#current-world")?.value === "falling-ball");
      assert.equal(await page.evaluate(() => typeof window.projects), "undefined");
    };
    const home = async () => {
      const url = page.url();
      await page.waitForTimeout(750);
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 1 });
      });
      await app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows()[0];
        w.focus();
        w.webContents.sendInputEvent({ type: "keyDown", keyCode: "O", modifiers: ["control", "shift"] });
      });
      await page.getByRole("heading", { name: "打开一个世界" }).waitFor();
      await assert.rejects(fetch(url));
    };
    await test({ app, page, home, workspace });
  } finally {
    if (proc.exitCode === null) {
      const ended = once(proc, "exit", { signal: AbortSignal.timeout(18000) });
      await app.evaluate(({ app, dialog }) => {
        dialog.showMessageBox = async () => ({ response: 1 });
        setTimeout(() => app.quit(), 20);
      });
      await ended;
    }
  }
}
async function snapshot(page, name) {
  if (process.env.DESKTOP_SCREENSHOTS)
    await page.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, name + ".png") });
}
await launch(async ({ app, page, workspace, home }) => {
  assert.equal(await page.locator(".recent").count(), 0);
  await snapshot(page, "home");
  await switchModel(page, "model-b");
  const open = page.getByRole("button", { name: "打开世界", exact: true });
  await app.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  });
  await open.click();
  await page.waitForFunction(() => !document.querySelector("button").disabled);
  assert.ok(page.url().endsWith("projects.html"));
  await page.getByRole("button", { name: "打开示例" }).click();
  await workspace();
  await page.getByText("workshop/model-b", { exact: true }).waitFor();
  await switchModel(page, "model-a");
  await page.getByText("studio/model-a", { exact: true }).waitFor();
  console.log("home and workspace model switch passed");
  await page.locator("#new-world").click();
  await page.locator("#wf-name").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#world-folder").waitFor({ state: "hidden" });
  await home();
  await page.getByText("falling-ball", { exact: true }).waitFor();
  await app.evaluate(
    ({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    },
    join(folder, "worlds"),
  );
  await open.click();
  await page.getByRole("alert").waitFor();
  await cp(join(runtime, "sample"), join(folder, "worlds", "sibling"), { recursive: true });
  await app.evaluate(
    ({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ filePaths: [path] });
    },
    join(folder, "worlds", "falling-ball"),
  );
  await open.click();
  await workspace();
  assert.deepEqual(await page.evaluate(() => fetch("/api/worlds").then((r) => r.json())), { id: "falling-ball", path: join(folder, "worlds", "falling-ball"), pending: false });
  assert.equal(
    await page.evaluate(() => fetch("/api/worlds/sibling/chat/status").then((r) => r.status)),
    404,
  );
  assert.equal(await page.locator("#agent-world-path").textContent(), join(folder, "worlds", "falling-ball"));
  const file = join(user, "recent-worlds.json");
  const current = join(folder, "worlds", "falling-ball"),
    sibling = join(folder, "worlds", "sibling"),
    example = join(user, "examples", "falling-ball");
  const history = async () => JSON.parse(await readFile(file, "utf8")).worlds;
  const external = async (worlds) => {
    await writeFile(file + ".new", JSON.stringify({ version: 1, worlds }));
    await rename(file + ".new", file);
  };
  const items = () => page.locator(".recent").evaluateAll((buttons) => buttons.map((b) => b.title));
  assert.deepEqual(await history(), [current, example]);
  const sidebar = page.getByRole("navigation", {name: "最近世界"}).getByRole("button");
  const verifySidebar = async (paths) => {
    await page.waitForFunction(expected => {
      const buttons = Array.from(document.querySelectorAll('#library nav button'));
      return buttons.length === expected.length && buttons.every((b, i) => b.title === expected[i])
        && buttons[0].getAttribute("aria-current") === "page"
        && document.querySelector("#agent-world-path")?.textContent === expected[0];
    }, paths);
  };
  await verifySidebar([current, example]);
  await sidebar.nth(1).click();
  await verifySidebar([example, current]);
  await sidebar.nth(1).click();
  await verifySidebar([current, example]);
  await external([current, sibling, example]);
  await verifySidebar([current, sibling, example]);
  await external([current, example]);
  await verifySidebar([current, example]);
  console.log("Packaged sidebar retained both same-named projects across switches and refreshed external history");
  const url = page.url();
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (_w, msg) => {
      if (msg.type === "warning") globalThis.warning = msg.message;
      return { response: 1 };
    };
  });
  await writeFile(file, "{");
  await page.locator("#world-settings").click();
  let warning;
  for (let i = 0; i < 50 && !warning; i++) {
    await page.waitForTimeout(100);
    warning = await app.evaluate(() => globalThis.warning);
  }
  assert.equal(warning, "最近世界记录未能保存");
  assert.equal(page.url(), url);
  assert.equal(await readFile(file, "utf8"), "{");
  await external([sibling, example]);
  await page.locator("#world-settings").click();
  await page.getByRole("heading", { name: "打开一个世界" }).waitFor();
  await page.locator(".recent").nth(2).waitFor();
  assert.deepEqual(await history(), [current, sibling, example]);
  assert.deepEqual(await items(), await history());
  await external([current, example]);
  await page.waitForFunction(() => document.querySelectorAll(".recent").length === 2);
  assert.deepEqual(await items(), await history());
  await external([sibling, current, example]);
  await page.waitForFunction(() => document.querySelector(".recent strong")?.textContent === "sibling");
  await external([current, example]);
  await page.waitForFunction(() => document.querySelectorAll(".recent").length === 2);
  console.log(
    "immediate history, invalid file protection, switch merge and live reload after repeated replacement passed",
  );
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ filePaths: [path] });
  }, folder);
  await page.getByRole("button", { name: "创建世界" }).click();
  const card = page.locator("#world-folder");
  await card.waitFor();
  assert.ok(await card.getByRole("button", { name: "继续" }).isDisabled());
  assert.ok((await page.locator("#wf-location").innerText()) === "选择位置");
  if (process.env.DESKTOP_SCREENSHOTS) {
    const b = await card.boundingBox();
    await page.screenshot({
      path: join(process.env.DESKTOP_SCREENSHOTS, "folder-card.png"),
      clip: { x: b.x - 24, y: b.y - 24, width: b.width + 48, height: b.height + 48 },
    });
  }
  await page.locator("#wf-name").fill("../office");
  await page.locator("#wf-location").click();
  assert.ok(await card.getByRole("button", { name: "继续" }).isDisabled());
  await page.locator("#wf-name").fill("worlds");
  await card.getByRole("button", { name: "继续" }).click();
  await card.getByText(/已有同名/).waitFor();
  await page.locator("#wf-name").fill("cancel-me");
  const target = join(folder, "cancel-me");
  assert.equal(await card.locator("b").innerText(), target);
  await card.getByRole("button", { name: "继续" }).click();
  await page.locator("#world-description").waitFor();
  assert.ok(!(await page.locator("#create-world").innerText()).includes(target));
  assert.ok(!existsSync(target));
  await page.locator("#create-cancel").click();
  assert.ok(!existsSync(target));
  console.log("card in both entries, invalid name, duplicate, path preview and cancel passed");
  await page.getByRole("heading", { name: "打开一个世界" }).waitFor();
  console.log("fresh home, cancel, sample, return, host cleanup, open project passed");
});
await launch(async ({ page, workspace }) => {
  await page.locator(".recent").first().waitFor();
  assert.equal(await page.locator(".recent").count(), 2);
  assert.equal(new Set(await page.locator(".recent small").allTextContents()).size, 2);
  await snapshot(page, "recent");
  await page.locator(".recent").first().click();
  await workspace();
  await page.getByText("studio/model-a", { exact: true }).waitFor();
  console.log("relaunch and recent project passed");
  if (env.DESKTOP_TEST_TERMINAL) {
    await page.locator("#agent-toggle").click();
    await page.waitForFunction(
      () => document.querySelector("#terminal-status").textContent === "Pi 终端已连接",
      undefined,
      { timeout: 180000 },
    );
    await page.waitForTimeout(3500);
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("/model workshop/model-b", { delay: 55 });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
    await page.keyboard.press("Enter");
    let model;
    for (let i = 0; i < 200; i++) {
      model = JSON.parse(await readFile(join(pi, "settings.json"), "utf8")).defaultModel;
      if (model === "model-b") break;
      if (i % 15 === 14) await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
    }
    assert.equal(model, "model-b");
    await page.locator("#agent-toggle").click();
    await page.getByText("workshop/model-b", { exact: true }).waitFor();
    console.log("terminal /model updated global Pi settings and chat");
  }
});
const records = JSON.parse(await readFile(join(user, "recent-worlds.json"), "utf8")).worlds;
assert.deepEqual(records, [join(folder, "worlds", "falling-ball"), join(user, "examples", "falling-ball")]);
await launch(async ({ page, workspace }) => {
  await page.locator(".recent").nth(1).click();
  await workspace();
  assert.equal(await page.locator("#agent-world-path").textContent(), records[1]);
  console.log("same name across roots, separate paths and user history passed");
});
if (env.DESKTOP_TEST_CREATE)
  await launch(async ({ app, page }) => {
    const parent = join(dir.path, "Third location");
    await mkdir(parent);
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ filePaths: [path] });
    }, parent);
    await page.getByRole("button", { name: "创建世界" }).click();
    await page.locator("#wf-name").fill("my-studio");
    await page.locator("#wf-location").click();
    await page.locator("#world-folder button[type=submit]").click();
    await page
      .locator("#world-description")
      .fill("new-office 请参考 https://threejs.org/manual/pages/voxel-geometry.html 先确认设计。");
    const resp = page.waitForResponse(
      (r) => r.url().endsWith("/api/worlds") && r.request().method() === "POST",
      { timeout: 200000 },
    );
    await page.locator("#create-submit").click();
    const result = await (await resp).json();
    assert.equal(result.id, "my-studio", JSON.stringify(result));
    assert.ok(existsSync(join(parent, result.id, "WORLD.md")));
    await page.waitForFunction((id) => document.querySelector("#current-world")?.value === id, result.id);
    assert.equal(
      JSON.parse(await readFile(join(user, "recent-worlds.json"), "utf8")).worlds[0],
      join(parent, result.id),
    );
    console.log("created under chosen parent and registered", result.id);
  });
