import test from "node:test";
import assert from "node:assert/strict";
import { Euler, Matrix4, Vector3 } from "three";
import {
  rigidFromRows,
  transformPoint,
  transformDirection,
  composeRigid,
  invertRigid,
  betweenFrames,
  openCVViewToGraphicsPose,
  graphicsPoseToOpenCVView,
  pixelMapping,
  webGLProjection,
} from "../src/coordinates/index.ts";

function close(actual, expected) {
  assert.equal(actual.length, expected.length);
  expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) < 1e-9, actual[i] + " vs " + v));
}
const identity = new Matrix4().elements;
test("row input, point translation and direction rotation", () => {
  const m = rigidFromRows([
    [0, -1, 0, 4],
    [1, 0, 0, 5],
    [0, 0, 1, 6],
    [0, 0, 0, 1],
  ]);
  close(transformPoint(m, [1, 0, 0]), [4, 6, 6]);
  close(transformDirection(m, [1, 0, 0]), [0, 1, 0]);
});
test("relative frames and composition agree with independent Three matrices", () => {
  for (let i = 0; i < 50; i++) {
    const a = new Matrix4().makeRotationFromEuler(new Euler(i / 9, 0.8, i / 3)).setPosition(1, 2, i);
    const b = new Matrix4().makeRotationFromEuler(new Euler(1, i / 3, 0.4)).setPosition(i, 1, -3);
    const rel = betweenFrames(a.elements, b.elements);
    close(rel, b.clone().invert().multiply(a).elements);
    close(composeRigid(b.elements, rel), a.elements);
    const rounded = a.elements.map((x) => Math.fround(x));
    close(invertRigid(rounded), new Matrix4().fromArray(rounded).invert().elements);
    close(graphicsPoseToOpenCVView(openCVViewToGraphicsPose(rounded)), rounded);
  }
});
test("invalid rigid frames rejected", () => {
  for (const [i, x] of [
    [0, -1],
    [0, 0],
    [5, 2],
    [1, 0.1],
    [7, 1],
    [13, NaN],
    [12, Infinity],
  ]) {
    const bad = [...identity];
    bad[i] = x;
    assert.throws(() => invertRigid(bad));
  }
  assert.throws(() => rigidFromRows([[1, 2, 3]]));
});
test("OpenCV camera orientation, pixel centers and clipping planes", () => {
  const k = { fx: 100, fy: 90, cx: 5, cy: 7, skew: 8, near: 0.25, far: 12 };
  const map = pixelMapping({ ...k, cameraToWorld: openCVViewToGraphicsPose(identity) });
  close(map.pixelToWorld(113, 97, 2), [2, 2, 2]);
  assert.deepEqual(map.worldToPixel([2, 2, 2]), { u: 113, v: 97, z: 2 });
  assert.equal(map.worldToPixel([1, 2, 0]), null);
  assert.equal(map.worldToPixel([1, 2, -1]), null);
  assert.throws(() => map.pixelToWorld(1, 2, 0));
  const size = { width: 200, height: 100 };
  const p = new Matrix4().fromArray(webGLProjection(k, size));
  for (const [z, ndc] of [
    [k.near, -1],
    [k.far, 1],
  ]) {
    const v = new Vector3(z, -z, -z).applyMatrix4(p);
    close([(v.x + 1) * 100 - 0.5, (1 - v.y) * 50 - 0.5, v.z], [113, 97, ndc]);
  }
  assert.throws(() => webGLProjection({ ...k, far: k.near }, size));
  assert.throws(() => webGLProjection(k, { ...size, width: 0 }));
  assert.throws(() => webGLProjection({ ...k, fx: NaN }, size));
});
