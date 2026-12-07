import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtempDisposable, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { join, resolve, toNamespacedPath } from "node:path";
import { test } from "node:test";
import { createWorkspaceOperations } from "../../coding-agent/src/core/tools/workspace-operations.ts";
import { prepareWorldTools } from "../../coding-agent/src/core/world-workspace/toolchain.ts";
import { refreshDesign } from "../../coding-agent/src/extensions/world-memory/design.ts";

test("world tools enforce separate grants for two worlds with the same name", async () => {
  await using temp = await mkdtempDisposable(join(await realpath(tmpdir()), "worldsplice sandbox-"));
  const root = temp.path;
  process.env.WORLDSPLICE_HOME = root;
  const win = process.platform === "win32";
  const secret = join(root, "pi", "auth.json");
  await mkdir(join(root, "pi"));
  await writeFile(secret, "fixture");
  const worlds = ["first", "second"].map(parent => join(root, parent, "garden"));
  const skill = join(root, "WorldAgent/skills/example");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "shared");
  await mkdir(join(root, "WorldEngine/src/coordinates"), { recursive: true });
  if (win) {
    const tools = join(root, "WorldAgent/pi/packages/coding-agent/resources/toolchains");
    await mkdir(tools, { recursive: true });
    await copyFile(resolve(import.meta.dirname, "../../coding-agent/resources/toolchains/windows.ps1"), join(tools, "windows.ps1"));
  }
  const controller = new AbortController();
  async function prepare(world, project = root) {
    await mkdir(world, { recursive: true });
    await writeFile(join(world, "WORLD.md"), "Garden design");
    await writeFile(join(world, "state.md"), "memory");
    await prepareWorldTools(project, root, world, join(root, "records", String(worlds.indexOf(world))), controller.signal);
  }
  const [a, b] = worlds;
  await prepare(a);
  const ops = createWorkspaceOperations(a, root, root);
  try {
    const draft = join(a, "game", "quoted '世界'.ts");
    await ops.write.writeFile(draft, "first draft");
    const peer = createWorkspaceOperations(a, root, root);
    try {
      assert.equal((await peer.read.readFile(join(a, "WORLD.md"))).toString(), "Garden design");
      await refreshDesign(a, async () => JSON.stringify({ status: "patch", edits: [{ before: "design", after: "with rain" }] }),
        { requests: ["Add rain"], tools: [] });
      // Both pre-existing Pi sessions keep working after the host atomically replaces WORLD.md.
      const [design] = await Promise.all([peer.read.readFile(join(a, "WORLD.md")), ops.edit.writeFile(draft, "rain")]);
      assert.equal(design.toString(), "Garden with rain");
    } finally {
      await peer.close();
    }
    assert.equal(await readFile(draft, "utf8"), "rain");
    // Register a second world after the first Pi sandbox is already running.
    await prepare(b, join(root, "second-library"));
    await ops.edit.writeFile(draft, "next draft");
    assert.equal((await ops.read.readFile(draft)).toString(), "next draft");
    assert.equal((await ops.read.readFile(join(skill, "SKILL.md"))).toString(), "shared");
    await ops.write.writeFile(join(a, "WORLD.md"), "edited");
    await assert.rejects(ops.write.writeFile(join(a, "state.md"), "overwrite"));
    await assert.rejects(ops.read.readFile(join(b, "WORLD.md")));
    await using listener = createServer(socket => socket.end());
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const check = [
      "import pathlib,os,socket",
      "try:\n socket.create_connection(('127.0.0.1', " + listener.address().port + "), 2).close()\nexcept OSError: pass\nelse: raise AssertionError('unexpected network access')", "p=pathlib.Path",
      ...[secret, join(b, "WORLD.md")].map(path => "try:\n p(" + JSON.stringify(path) + ").read_bytes()\nexcept OSError: pass\nelse: raise AssertionError('outside workspace')"),
      "assert 'WORLDSPLICE_TOKEN' not in os.environ",
      "p('output/result').write_text('ok')",
    ].join("\n");
    await ops.write.writeFile(join(a, "game/probe.py"), check);
    const output = [];
    const options = { onData: chunk => output.push(chunk), env: { WORLDSPLICE_TOKEN: "fixture" } };
    const result = await ops.shell.exec("python game/probe.py", a, options);
    assert.equal(result.exitCode, 0, Buffer.concat(output).toString());
    assert.equal(await readFile(join(a, "output/result"), "utf8"), "ok");
    assert.equal((await ops.shell.exec("exit 17", a, options)).exitCode, 17);
    assert.equal(await readFile(join(b, "WORLD.md"), "utf8"), "Garden design");
    assert.equal(await readFile(join(a, "state.md"), "utf8"), "memory");
    if (win) {
      // A user script can print a native-looking error after performing a side effect.
      const message = `write root '${toNamespacedPath(join(a, "WORLD.md"))}' has no persistent grant recorded for it`;
      const command = "[IO.File]::AppendAllText('output/count', 'x'); [Console]::Error.WriteLine('" +
        message.replaceAll("'", "''") + "'); exit 1";
      assert.equal((await ops.shell.exec(command, a, options)).exitCode, 1);
      assert.equal(await readFile(join(a, "output/count"), "utf8"), "x");
      const other = join(a, "unrelated.tmp");
      await writeFile(other, "not a memory update");
      await rename(other, join(a, "WORLD.md"));
      await assert.rejects(ops.read.readFile(draft), /no persistent grant recorded/);
    }
  } finally {
    await ops.close();
  }
});
