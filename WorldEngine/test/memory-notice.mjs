import assert from "node:assert/strict";
import { mkdtempDisposable, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { agentApi } from "../src/browser/build/vite-host.ts";
import { browserDeps } from "../src/browser/build/browser-deps.ts";
import { defaultCaptureBrowser } from "../src/cli/world-page.ts";
import { queueWorldMemory } from "../../WorldAgent/pi/packages/coding-agent/dist/extensions/world-memory/update.js";
import { inspectMemory } from "../../WorldAgent/pi/packages/coding-agent/dist/extensions/world-memory/store.js";
import { emptyMemory } from "../../WorldAgent/pi/packages/coding-agent/dist/extensions/world-memory/document.js";

await using temp = await mkdtempDisposable(join(tmpdir(), "worldsplice-memory-"));
const world = join(temp.path, "worlds", "garden");
for (const id of ["garden", "studio"]) {
  const dir = join(temp.path, "worlds", id);
  await mkdir(join(dir, ".worldsplice"), { recursive: true });
  await writeFile(join(dir, ".worldsplice/revisions.json"), "{}");
}
const source = join(world, "game/client.ts");
await mkdir(join(world, "game"));
await writeFile(
  join(world, "state.md"),
  emptyMemory.replace("## Overview", "## Overview\n\nA small garden."),
);
const run = (propose) => queueWorldMemory(world, { propose, evidence: { requests: [], tools: [] } });
const noChange = async () => JSON.stringify({ status: "no_change" });
const stamp = async () => (await inspectMemory(world)).metadata.lastUpdatedAt;
const patch = (before, after) => async () =>
  JSON.stringify({ status: "patch", edits: [{ before, after }] });
const server = await createServer({
  configFile: false,
  root: resolve(import.meta.dirname, "../src/browser"),
  cacheDir: join(temp.path, "vite"),
  plugins: [agentApi(join(temp.path, "WorldEngine"))],
  optimizeDeps: browserDeps,
  server: { host: "127.0.0.1", port: 0, hmr: false },
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: defaultCaptureBrowser });
  const page = await browser.newPage();
  await page.route("**/chat/status", (route) =>
    route.fulfill({
      json: {
        status: "ready",
        model: "test",
        messages: [{ role: "assistant", text: "已完成场景编辑。" }],
      },
    }),
  );
  const open = async () => {
    await page.goto(server.resolvedUrls.local[0] + "?world=garden&capture=1");
    await page.evaluate(async () => (await import("/agent-chat.ts")).startWorkspace());
    await page.locator(".chat-message").waitFor();
  };
  await open();
  const time = page.locator(".memory-status time");
  const shown = async (value) => {
    await page.waitForFunction(
      (iso) => document.querySelector(".memory-status time")?.dateTime === iso,
      new Date(value).toISOString(),
    );
    assert.equal(await time.count(), 1);
    assert.match(await page.locator(".memory-status").textContent(), /世界记忆已更新/);
  };
  const draft = page.locator("#agent-input");
  await draft.fill("保留草稿");
  await run(noChange);
  assert.ok((await inspectMemory(world)).fresh);
  assert.equal(await stamp(), undefined);
  await writeFile(source, 'export const flowers = ["rose"];\n');
  await run(async () => "invalid");
  assert.ok((await inspectMemory(world)).metadata.failure);
  assert.equal(await stamp(), undefined);
  assert.equal(await time.count(), 0);
  let propose = patch("## Architecture", "## Architecture\n\n- `game/client.ts` — flower list");
  if (process.env.WORLDSPLICE_TEST_REAL_MEMORY === "1") {
    const { configureHttpDispatcher } = await import(
      "../../WorldAgent/pi/packages/coding-agent/dist/core/http-dispatcher.js"
    );
    configureHttpDispatcher();
    const { createAgentSession, SessionManager } = await import(
      "../../WorldAgent/pi/packages/coding-agent/dist/index.js"
    );
    const { memoryAgent } = await import(
      "../../WorldAgent/pi/packages/coding-agent/dist/extensions/world-memory/agent.js"
    );
    const { session } = await createAgentSession({
      cwd: world,
      sessionManager: SessionManager.inMemory(world),
    });
    try {
      console.log("Memory Agent", session.model.provider, session.model.id);
      propose = memoryAgent(world, session.model);
    } finally {
      session.dispose();
    }
  }
  await run(propose);
  const first = await stamp();
  assert.ok(first, JSON.stringify((await inspectMemory(world)).metadata.failure));
  assert.match(await readFile(join(world, "state.md"), "utf8"), /game\/client.ts/);
  await shown(first);
  assert.equal(await draft.inputValue(), "保留草稿");
  assert.ok(await draft.evaluate((el) => el === document.activeElement));
  if (process.env.WORLDSPLICE_MEMORY_SCREENSHOT)
    await page.locator("#agent-panel").screenshot({ path: process.env.WORLDSPLICE_MEMORY_SCREENSHOT });
  await writeFile(source, 'export const flowers = ["rose"]; // comment\n');
  await run(noChange);
  assert.equal(await stamp(), first);
  await writeFile(source, 'export const flowers = ["rose", "lily"];\n');
  await run(async () => "invalid");
  assert.equal(await stamp(), first);
  await run(patch("## Notes", "## Notes\n\nAdded a lily."));
  const second = await stamp();
  assert.ok(second > first);
  await shown(second);
  await page.locator("#world-select").selectOption("studio");
  await time.waitFor({ state: "detached" });
  await page.locator("#world-select").selectOption("garden");
  await shown(second);
  await open();
  await shown(second);
  console.log("Verified async memory write, no change, failure, repeat, focus, switch and reload");
} finally {
  await browser?.close();
  await server.close();
}
