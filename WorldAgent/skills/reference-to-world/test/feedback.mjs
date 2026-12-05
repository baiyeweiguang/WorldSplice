import assert from "node:assert/strict";
import test from "node:test";
import { depthFeedback } from "../scripts/depth-feedback.mjs";

test("weights rays across views, tracks entity names across slot changes, separates missing rays", async () => {
  const scorer = depthFeedback();
  const size = { width: 4, height: 1 },
    rgb = Buffer.alloc(12);
  const images = {
    referenceDepth: Buffer.alloc(12, 5),
    currentDepth: Buffer.alloc(12, 6),
    error: Buffer.alloc(12, 7),
  };
  const files = new Map();
  const write = async (name, size, data) => files.set(name, { size, data });
  const f = scorer.start(size, ["desk", "hidden"], { rgb }, rgb);
  f.pixel(0, "desk", true, -0.1, "conflict");
  f.pixel(1, undefined, false, 1, "missing");
  f.pixel(2, "desk", true, 0.2, "missing");
  f.pixel(3, undefined, true, 0, "matched");
  const view = await f.finish(0, images, ".", write);
  const mask = files.get(view.entities.desk.image);
  assert.equal(mask.size.width, 9);
  assert.deepEqual(
    [...mask.data].filter((_, i) => i % 3 === 0),
    [5, 0, 5, 6, 0, 6, 7, 0, 7],
  );
  const b = scorer.start(size, ["hidden", "desk"], { rgb }, rgb);
  b.pixel(2, "desk", true, 0, "matched");
  await b.finish(1, images, ".", write);
  const fdb = scorer.finish();
  assert.equal(fdb.global.valid, 5);
  assert.equal(fdb.unassigned.valid, 2);
  assert.equal(fdb.unassigned.noSurface, 1);
  const d = fdb.entities.desk;
  assert.equal(d.matchFraction, 1 / 3);
  assert.equal(d.tooNear, 1);
  assert.equal(d.tooFar, 1);
  assert.equal(d.diagnostic.frame, 0);
  assert.ok(Math.abs(d.medianAbsoluteRelativeOnHit - 0.1) < 0.0001);
  assert.equal(fdb.entities.hidden.matchFraction, null);
  assert.equal(fdb.entities.hidden.diagnostic, null);
});
