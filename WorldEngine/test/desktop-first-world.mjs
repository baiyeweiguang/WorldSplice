import { createServer } from "node:http";
import assert from "node:assert/strict";
import { mkdtempDisposable, mkdir, realpath, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { _electron } from "playwright-core";
import { executable } from "../scripts/desktop-paths.mjs";
import { modelFixture } from "./helpers/model-fixture.mjs";

await using temp = await mkdtempDisposable(join(await realpath(tmpdir()), "ws-first-"));
const user = join(temp.path, "user"),
  profile = join(temp.path, "profile"),
  parent = join(temp.path, "My Worlds");
await mkdir(parent);
await mkdir(profile);
const brief = {
  title: "石桥庭院",
  premise: "在雨后的小院里散步。",
  goals: ["穿过石桥"],
  layout: ["桥在小院中央"],
  interactions: ["向前行走"],
  acceptance: ["能够走到桥的另一端"],
  questions: [],
};
let count = 0;
const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  let raw = "";
  for await (const buf of req) raw += buf;
  const { model } = JSON.parse(raw);
  const content = ++count === 1 ? JSON.stringify(brief) : "已收到庭院设计";
  res.setHeader("Content-Type", "text/event-stream");
  for (const [delta, finish_reason] of [
    [{ role: "assistant", content }, null],
    [{}, "stop"],
  ]) {
    res.write(
      "data: " +
        JSON.stringify({
          id: "local-test",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n",
    );
  }
  res.end("data: [DONE]\n\n");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
server.unref();
await modelFixture(user, "http://127.0.0.1:" + server.address().port + "/v1");
const env = { ...process.env };
for (const k of Object.keys(env))
  if (k.toLowerCase() === "path" || /^(WORLDSPLICE_|PI_|NODE_)/i.test(k)) delete env[k];
Object.assign(env, {
  WORLDSPLICE_HOME: user,
  NO_PROXY: "localhost,127.0.0.1",
  PATH: join(env.SystemRoot, "System32") + ";" + env.SystemRoot,
});
const app = await _electron.launch({
  executablePath: executable,
  env,
  cwd: temp.path,
  args: ["--user-data-dir=" + profile],
});
try {
  const page = await app.firstWindow();
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ filePaths: [path] });
  }, parent);
  await page.getByRole("button", { name: "创建世界" }).click();
  await page.locator("#wf-name").fill("garden");
  await page.locator("#wf-location").click();
  await page.locator("#world-folder button[type=submit]").click();
  await page.locator("#world-description").fill("建一座可以漫游的庭院。");
  const resp = page.waitForResponse(
    (r) => r.url().endsWith("/api/worlds") && r.request().method() === "POST",
    { timeout: 180000 },
  );
  await page.locator("#create-submit").click();
  const result = await (await resp).json();
  if(!result.id) console.error((await readFile(join(user,"desktop.log"),"utf8")).slice(-3000));
  assert.equal(result.id, "garden", JSON.stringify(result));
  const world = join(parent, "garden");
  assert.match(await readFile(join(world, "WORLD.md"), "utf8"), /石桥庭院/);
  await page.waitForFunction(() => document.querySelector("#world-select")?.value === "garden");
  assert.ok(JSON.parse(await readFile(join(world, ".worldsplice/revisions.json"), "utf8")));
  const recent = JSON.parse(await readFile(join(user, "recent-worlds.json"), "utf8"));
  assert.equal(recent.worlds[0].toLowerCase(), world.toLowerCase());
  console.log("Created first world with bundled toolchain and recorded it in recent worlds.");
} finally {
  const ended = once(app.process(), "exit", { signal: AbortSignal.timeout(18000) });
  await app.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1 });
    setTimeout(() => app.quit(), 20);
  });
  await ended;
  server.closeAllConnections();
  server.close();
}
