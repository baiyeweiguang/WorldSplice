import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtempDisposable, writeFile, symlink } from "node:fs/promises";
import { existingLibrary } from "../src/server/paths.ts";
import { worldsRoot, worldRecords } from "../src/world-library.ts";

test("existing adjacent library keeps its session directory, unrelated library stays separate", async () => {
  await using d = await mkdtempDisposable(join(tmpdir(), "desktop-library-"));
  const root = join(d.path, "worlds"),
    other = join(d.path, "other");
  await mkdir(root);
  await mkdir(other);
  assert.equal(existingLibrary(root), undefined);
  await mkdir(join(d.path, "harness-data"));
  assert.equal(existingLibrary(other), undefined);
  const home = existingLibrary(root);
  assert.equal(
    worldRecords(home, join(worldsRoot(home), "sample")),
    join(d.path, "harness-data", "worlds", "sample"),
  );
});

test("selecting a physical workspace preserves records indexed under its junction", async () => {
  await using d = await mkdtempDisposable(join(tmpdir(), "desktop-alias-"));
  const home = join(d.path, "project"),
    root = join(home, "worlds"),
    alias = join(d.path, "worlds");
  await mkdir(root, { recursive: true });
  await mkdir(join(home, "harness-data"));
  await symlink(root, alias, "junction");
  await writeFile(join(home, "harness-data/world-library.json"), JSON.stringify({ root: alias }));
  assert.equal(existingLibrary(alias), home);
  assert.equal(existingLibrary(root), home);
  assert.equal(worldsRoot(existingLibrary(root)), alias);
});

test("independent folders keep their own history; reopening and missing directories", async () => {
  const { projectStore } = await import("../src/desktop/projects.ts");
  const { rename } = await import("node:fs/promises");
  await using dir = await mkdtempDisposable(join(tmpdir(), "home-projects-"));
  const a = join(dir.path, "Studio", "office"),
    b = join(dir.path, "Workshop", "office");
  for (const folder of [a, b]) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "state.json"), "{}");
    await writeFile(join(folder, "WORLD.md"), "# Office");
  }
  const store = projectStore(dir.path, dir.path, dir.path);
  assert.throws(() => store.folder(dir.path));
  assert.notEqual(worldRecords(dir.path, a), worldRecords(dir.path, b));
  store.remember(a);
  store.remember(b);
  assert.deepEqual(
    store.recent().map((i) => i.root),
    [b, a],
  );
  assert.notEqual(store.recent()[0].id, store.recent()[1].id);
  store.remember(a);
  assert.deepEqual(
    store.recent().map((i) => i.root),
    [a, b],
  );
  const old = join(dir.path, "old");
  await mkdir(join(old, "harness-data"), { recursive: true });
  await writeFile(
    join(old, "harness-data/world-library.json"),
    JSON.stringify({ root: join(dir.path, "Studio") }),
  );
  await writeFile(join(dir.path, "library-home.json"), JSON.stringify({ home: old }));
  assert.equal(store.folder(a).data, old);
  await rename(a, a + "-moved");
  assert.deepEqual(
    store.recent().map((i) => i.root),
    [b],
  );
});
