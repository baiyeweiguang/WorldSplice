import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { browserDeps } from "../src/browser/build/browser-deps.ts";
import { defaultCaptureBrowser } from "../src/cli/world-page.ts";
import { referencePrompt } from "../src/server/reference-request.ts";
import { userText } from "../src/server/pi-chat.ts";

const reference = { id: "abcd01234567", kind: "video", dir: "private-directory" };
const message = "整理桌面" + referencePrompt(reference, "edit");
assert.ok(!message.includes(reference.dir));
assert.ok(message.includes("output/observations/" + reference.id));
assert.equal(
  userText(message + "\n\n[WorldSplice observation] {}"),
  "整理桌面\n\n参考视频 · 按描述增改 · abcd01234567",
);

await using temp = await mkdtempDisposable(join(tmpdir(), "worldsplice-ui-"));
const server = await createServer({
  configFile: false,
  root: join(import.meta.dirname, "../src/browser"),
  cacheDir: temp.path,
  optimizeDeps: browserDeps,
  server: { port: 0, host: "127.0.0.1", watch: null, hmr: false },
});
try {
  await server.listen();
  const browser = await chromium.launch({ channel: defaultCaptureBrowser });
  try {
    const page = await browser.newPage();
    await page.routeWebSocket("**/chat/memory", (socket) =>
      socket.send(JSON.stringify({ updatedAt: null })),
    );
    const uploads = [],
      messages = [];
    let phase = "inference";
    await page.route("**/api/worlds**", async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname.slice("/api/worlds".length);
      const reply = (json) => route.fulfill({ json });
      if (path === "/settings/root") return reply({ root: "fixture" });
      if (!path && req.method() === "GET") return reply(["a", "b"]);
      if (path.endsWith("/chat/status"))
        return reply({ status: "ready", model: "test/vision", messages: [] });
      if (path.includes("/references/")) {
        if (req.method() === "PUT") uploads.push({ path, type: req.headers()["content-type"] });
        return reply({ phase, result: reference, error: "素材解码失败" });
      }
      if (req.method() === "POST") {
        messages.push(req.postDataJSON());
        if (!path) return reply({ id: "new" });
        return route.fulfill({ body: '{"type":"done","aborted":false}\n' });
      }
      return route.abort();
    });
    await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/?capture=1");
    await page.evaluate(async () => {
      const { startWorkspace } = await import("/agent-chat.ts");
      startWorkspace();
    });
    const loc = (s) => page.locator(s);
    const choose = (root, name) =>
      loc(root + " input").setInputFiles({
        name,
        mimeType: "application/octet-stream",
        buffer: Buffer.from("fixture"),
      });
    assert.equal(await loc("#edit-mode").count(), 0);
    assert.equal(await page.getByRole("heading", { name: "渲染Proxy推流" }).count(), 1);
    assert.equal(await page.getByRole("checkbox", { name: "渲染Proxy推流" }).count(), 1);
    assert.ok(await loc(".brand img").evaluate((img) => img.complete && img.naturalWidth > 0));
    const chat = "#chat-reference",
      create = "#create-reference";
    await loc(".search input").fill("b");
    assert.equal(await loc("nav button").count(), 1);
    await loc("nav button").click();
    assert.equal(await loc("#world-select").inputValue(), "b");
    await loc(".search input").fill("");
    await loc("#library-toggle").click();
    assert.equal(await loc(".sidebar").isVisible(), false);
    await loc("#library-toggle").click();
    await loc(".suggestions button").first().click();
    assert.match(await loc("#agent-input").inputValue(), /空间布局/);
    assert.equal(messages.length, 0);
    await loc("#agent-input").fill("");
    const canvas = await loc("#world-view").elementHandle();
    await page.evaluate(async () => {
      const store = await import("/ui/conversation.ts");
      store.renderMessages([]);
      const t = store.appendTool({ name: "world_query", state: "running" });
      t.update({ name: "world_query", state: "success" });
      const reply = store.append({ role: "assistant", text: "**流式" });
      reply.add("回复**");
    });
    await loc(".answer strong").waitFor();
    assert.equal(await loc(".answer strong").textContent(), "流式回复");
    await loc(".tool-group summary").click();
    assert.equal(await loc('.chat-tool[data-state="success"]').isVisible(), true);
    await loc("#drawer-toggle").click();
    assert.equal(await loc("#agent-panel").isVisible(), false);
    await loc("#drawer-toggle").click();
    assert.ok(await canvas.evaluate((el) => el === document.getElementById("world-view")));
    await page.setViewportSize({ width: 390, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 800 });
    await loc("#new-world").click();
    await choose(create, "office.mp4");
    await loc("#create-submit").click();
    await loc(create + " .abort").click();
    await page.waitForFunction(() =>
      document.querySelector("#create-status").textContent.includes("取消"),
    );
    assert.equal(messages.length, 0);
    phase = "complete";
    await loc("#create-submit").click();
    await page.waitForFunction(() => document.querySelector("#world-select").value === "new");
    assert.equal(uploads.at(-1).path, "/references/" + messages[0].reference);
    assert.equal(uploads.at(-1).type, "video/mp4");
    await choose(chat, "photo.jpg");
    await loc(chat + " select").selectOption("rebuild");
    await loc("#world-select").selectOption("b");
    assert.equal(await loc(chat + " .reference-card").isVisible(), false);
    await choose(chat, "other.jpg");
    await loc("#agent-input").fill("增加桌子");
    phase = "failed";
    await loc("#agent-send").click();
    await page.waitForFunction(() =>
      document.querySelector("#agent-feedback").textContent.includes("解码失败"),
    );
    assert.equal(messages.length, 1);
    assert.equal(await loc("#agent-input").inputValue(), "增加桌子");
    phase = "complete";
    for (const scope of ["edit", "rebuild"]) {
      if (scope === "rebuild") {
        await choose(chat, "office.mp4");
        await loc(chat + " select").selectOption("rebuild");
        await loc("#agent-input").fill("整体重建");
      }
      await loc("#agent-send").click();
      await loc(chat + " .reference-card").waitFor({ state: "hidden" });
      const { reference } = messages.at(-1);
      assert.equal(reference.scope, scope);
      assert.equal(uploads.at(-1).path, "/b/references/" + reference.job);
      assert.equal(uploads.at(-1).type, scope === "edit" ? "image/jpeg" : "video/mp4");
    }
    console.log("Reference creation, cancel, world switch, failure retry and edit scopes passed");
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
