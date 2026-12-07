import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposable, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { semanticCoverage } from "../scripts/semantic-coverage.mjs";

test("depth-identical supporting surface cannot explain a reference prop; repeated views share a region", async () => {
  await using cache = await mkdtempDisposable(join(tmpdir(), "ws-semantic-"));
  const size = { width: 8, height: 8 },
    valid = new Uint8Array(64).fill(1),
    depth = new Float32Array(64).fill(1);
  const semantic = new Uint16Array(64);
  for (let y = 2; y < 6; y++) semantic.fill(1, 8 * y + 2, 8 * y + 6);
  const ref = {
    valid,
    depth,
    semantic,
    labels: { 0: "desk", 1: "bag" },
    calibration: {
      cameraToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      fx: 8,
      fy: 8,
      cx: 3.5,
      cy: 3.5,
      skew: 0,
    },
  };
  const capture = {
    semanticGroups: ["surface", "thing"],
    semanticClasses: { surface: "desk", thing: "bag" },
  };
  async function score(remove) {
    const ids = Buffer.alloc(128);
    for (let i = 0; i < 64; i++) ids.writeUInt16BE(semantic[i] && !remove ? 3 : 2, 2 * i);
    const result = semanticCoverage(size, [], cache.path);
    for (const frame of [0, 1]) await result.frame({ ...ref, frame }, capture, ids, valid);
    return result.finish();
  }
  const present = await score(false),
    missing = await score(true);
  assert.equal(present.signature, missing.signature);
  assert.equal((await readdir(cache.path)).length, 1);
  assert.equal(present.coverage, 1);
  assert.equal(missing.coverage, 0.5);
  const bag = missing.regions.find((r) => r.label === "bag");
  assert.equal(bag.diagnosis, "potential-omission");
  assert.equal(bag.views.length, 2);
  assert.deepEqual(bag.bestView, { frame: 0, box: [2, 2, 6, 6], occupyingEntity: "surface" });
});
