import assert from "node:assert/strict";
import { mkdtempDisposable, mkdir, readFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { _electron } from "playwright-core";
import { executable } from "../scripts/desktop-paths.mjs";
import { loginFixture } from "./helpers/login-fixture.mjs";
import { modelFixture } from "./helpers/model-fixture.mjs";

await using d = await mkdtempDisposable(join(tmpdir(), "desktop-login-"));
const home = join(d.path, "user"),
  profile = join(d.path, "electron");
await mkdir(profile);
const pi = await modelFixture(home);
using fixture = await loginFixture(home);
const env = { ...process.env, WORLDSPLICE_HOME: home, NO_PROXY: "localhost,127.0.0.1" };
delete env.PI_OFFLINE;
delete env.WORLDSPLICE_DATA_HOME;
delete env.PI_CODING_AGENT_DIR;
if (env.WORLDSPLICE_TEST_PACKAGE) {
  for (const key of Object.keys(env))
    if (key.toLowerCase() === "path" || (key.startsWith("WORLDSPLICE_") && key !== "WORLDSPLICE_HOME"))
      delete env[key];
  env.PATH = process.platform === "win32" ? join(env.SystemRoot, "System32") + ";" + env.SystemRoot : "/usr/bin:/bin";
}
const app = await _electron.launch({
  executablePath: executable,
  env,
  args: ["--user-data-dir=" + profile],
  cwd: d.path,
});
const settings = async () => JSON.parse(await readFile(join(pi, "settings.json"), "utf8"));
try {
  const page = await app.firstWindow(),
    card = page.locator("#model-card");
  page.setDefaultTimeout(30000);
  await app.evaluate(({ shell }, base) => {
    // Intercept only the handoff to the OS browser and follow the local redirect.
    shell.openExternal = async (url) => {
      if (new URL(url).origin === base) await fetch(url);
    };
  }, fixture.base);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const shot = async (name) => {
    if (process.env.DESKTOP_SCREENSHOTS)
      await card.screenshot({ path: join(process.env.DESKTOP_SCREENSHOTS, name + ".png") });
  };
  const pick = async (id) => {
    await button("添加提供方").click();
    await card.locator(".pl-provider").first().waitFor();
    if (id === "openai-codex") {
      console.log("Pi providers in card", await card.locator(".pl-provider").count());
      await shot("login-providers");
    }
    await card.getByRole("textbox", { name: "搜索提供方" }).fill(id);
    await card.locator('[data-provider="' + id + '"]').click();
  };
  const saved = async () => {
    await card.locator(".mc-status").waitFor();
    await card.locator(".mc-option").filter({ hasText: "test-chat" }).waitFor();
  };
  const open = () => button("更换模型").click();
  await open();
  await pick("openai-codex");
  await button("浏览器登录").click();
  const link = card.getByRole("link", { name: "打开授权页面" });
  await link.waitFor();
  assert.equal(new URL(await link.getAttribute("href")).origin, "https://auth.openai.com");
  assert.equal(await card.locator("#pl-value").count(), 0);
  assert.equal(await card.getByText("所有世界共用").count(), 0);
  await shot("login-browser");
  await button("手动输入授权码").click();
  assert.equal(await card.locator("#pl-value").getAttribute("type"), "password");
  await page.keyboard.press("Escape");
  await card.waitFor({ state: "hidden" });
  assert.equal(
    (await readFile(join(pi, "auth.json"), "utf8").then(JSON.parse, () => ({})))["openai-codex"],
    undefined,
  );
  console.log("Codex browser link, manual input and cancel passed");
  await open();
  await pick(fixture.id);
  await card.getByRole("button", { name: /API Key/i }).click();
  const input = card.locator("#pl-value");
  assert.equal(await input.getAttribute("type"), "password");
  await input.fill("simulated-key");
  await shot("login-key");
  await input.press("Enter");
  await saved();
  assert.equal((await fixture.auth()).key, "simulated-key");
  assert.equal((await settings()).defaultProvider, "studio");
  assert.equal(await input.count(), 0);
  console.log("Home API key and catalog refresh passed");
  await pick(fixture.id);
  await card.getByRole("button", { name: /账号授权/ }).click();
  await button("浏览器登录").click();
  await link.click();
  await saved();
  assert.equal((await fixture.auth()).access, "simulated-access");
  assert(fixture.paths.includes("/authorize"));
  console.log("Browser handoff and callback passed");
  await page.keyboard.press("Escape");
  await button("打开示例").click();
  await page.waitForURL("http://127.0.0.1:*/**");
  await page.getByText("studio/model-a", { exact: true }).waitFor();
  await open();
  await pick(fixture.id);
  await card.getByRole("button", { name: /账号授权/ }).click();
  await button("设备码登录").click();
  await card.getByText("ABCD-EFGH").waitFor();
  await saved();
  assert(fixture.paths.includes("/v1/oauth/device"));
  await card.locator(".mc-option").filter({ hasText: "test-chat" }).click();
  console.log("Workspace device login passed");
  await card.locator(".mc-apply").click();
  await page.waitForFunction(
    () => !document.querySelector("#model-card").open || document.querySelector('#model-card [role="alert"]'),
  );
  assert.equal(await card.locator('[role="alert"]').count(), 0);
  await card.waitFor({ state: "hidden" });
  assert.equal((await settings()).defaultProvider, fixture.id);
  await page.getByText(fixture.id + "/test-chat", { exact: true }).waitFor();
  console.log("Workspace device login, model switch and active chat passed");
} finally {
  const ended = once(app.process(), "exit", { signal: AbortSignal.timeout(18000) });
  await app.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1 });
    setTimeout(() => app.quit(), 20);
  });
  await ended;
}
