import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { browserDeps } from "../src/browser/build/browser-deps.ts";
import { defaultCaptureBrowser } from "../src/cli/world-page.ts";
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
    const messages = [];
    let rejectUpload = false;
    let workspace = { id: "b", path: "/fixture/b", pending: false };
    await page.route("**/api/worlds**", async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname.slice("/api/worlds".length);
      const reply = (json) => route.fulfill({ json });
      if (!path && req.method() === "GET") return reply(workspace);
      if (path.endsWith("/chat/status"))
        return reply({ status: "ready", model: "test/vision", messages: [] });
      if (req.method() === "POST") {
        assert.ok(!path.includes("/references/"));
        const data = await new Response(req.postDataBuffer(), { headers: req.headers() }).formData();
        if (rejectUpload) return route.fulfill({ status: 400, json: { error: "附件传输失败" } });
        const file = data.get("attachment");
        messages.push({ path, message: JSON.parse(data.get("message")), filename: file.name, type: file.type, bytes: await file.text() });
        if (!path) return reply({ id: "new" });
        return route.fulfill({ body: '{"type":"done","aborted":false}\n' });
      }
      return route.abort();
    });
    const openWorkspace = async () => {
      await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/?capture=1");
      await page.evaluate(async () => {
        const { startWorkspace } = await import("/agent-chat.ts");
        startWorkspace();
      });
    };
    await openWorkspace();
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
    await page.waitForFunction(() => document.querySelector("#current-world").value === "b");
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
    workspace = { id: "new", path: "/other/new", pending: true };
    await openWorkspace();
    await choose(create, "office.mp4");
    const prompt = "从参考视频重建房间，支持第一人称漫游";
    await loc("#world-description").fill(prompt);
    await loc("#create-submit").click();
    await page.waitForFunction(() => document.querySelector("#current-world").value === "new");
    assert.deepEqual(messages, [{ path: "", message: { description: prompt }, filename: "office.mp4", type: "video/mp4", bytes: "fixture" }]);
    await choose(chat, "photo.jpg");
    workspace = { id: "b", path: "/fixture/b", pending: false };
    await openWorkspace();
    await page.waitForFunction(() => document.querySelector("#current-world").value === "b");
    assert.equal(await loc(chat + " .reference-card").isVisible(), false);
    await choose(chat, "other.jpg");
    await loc("#agent-input").fill("增加桌子");
    rejectUpload = true;
    await loc("#agent-send").click();
    await page.waitForFunction(() => document.querySelector("#agent-feedback").textContent.includes("附件传输失败"));
    assert.equal(await loc("#agent-input").inputValue(), "增加桌子");
    rejectUpload = false;
    await loc("#agent-send").click();
    await loc(chat + " .reference-card").waitFor({ state: "hidden" });
    assert.deepEqual(messages[1], { path: "/b/chat/reply", message: { message: "增加桌子" }, filename: "other.jpg", type: "image/jpeg", bytes: "fixture" });
    console.log("Creation and chat deliver the original text and file in one request; failed uploads retain the draft");
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
