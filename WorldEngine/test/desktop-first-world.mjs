import assert from "node:assert/strict";
import { mkdtempDisposable, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { _electron } from "playwright-core";
import { executable } from "../scripts/desktop-paths.mjs";
import { modelFixture } from "./helpers/model-fixture.mjs";

await using temp = await mkdtempDisposable(join(tmpdir(), "ws-first-"));
const user = join(temp.path, "user"),
  profile = join(temp.path, "profile"),
  parent = join(temp.path, "My Worlds");
await mkdir(parent);
await mkdir(profile);
await modelFixture(user);
const env = { ...process.env };
for (const k of Object.keys(env))
  if (k.toLowerCase() === "path" || /^(WORLDSPLICE_|PI_|NODE_)/i.test(k)) delete env[k];
Object.assign(env, { WORLDSPLICE_HOME: user, PATH: join(env.SystemRoot, "System32") + ";" + env.SystemRoot });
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
  assert.equal(result.id, "garden", JSON.stringify(result));
  const world = join(parent, "garden");
  assert.match(await readFile(join(world, "WORLD.md"), "utf8"), /庭院/);
  await page.waitForFunction(() => document.querySelector("#world-select")?.value === "garden");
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
}
