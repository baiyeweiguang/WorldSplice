import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { referencePreview, saveReference } from "../../WorldAgent/skills/web-reference-research/scripts/store.ts";

test("selections deduplicate by bytes, retain provenance and serve only an intact saved image", async () => {
  await using world = await mkdtempDisposable(join(tmpdir(), "worldsplice-refs-"));
  const image = Buffer.from("sample image bytes");
  const source = { category: "photo", url: "https://example.org/a.jpg", page: "https://example.org/a", use: "Entrance silhouette" };
  const saved = saveReference(world.path, image, "image/jpeg", source);
  saveReference(world.path, image, "image/jpeg", source);
  const later = saveReference(world.path, image, "image/jpeg", { ...source, category: "frame", timestamp: "00:03" });
  assert.deepEqual(later, saved);
  const manifest = JSON.parse(await readFile(join(world.path, "output/references/web/manifest.json"), "utf8"));
  assert.equal(manifest.references.length, 1);
  assert.equal(manifest.references[0].sources.length, 2);
  assert.deepEqual(referencePreview(world.path, saved.id)?.bytes, image);
  assert.equal(referencePreview(world.path, "../other"), undefined);
  await writeFile(join(world.path, saved.path), Buffer.alloc(image.length));
  assert.equal(referencePreview(world.path, saved.id), undefined);
  saveReference(world.path, image, "image/jpeg", source);
  assert.deepEqual(referencePreview(world.path, saved.id)?.bytes, image);
});
