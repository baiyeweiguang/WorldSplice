import test from "node:test";
import assert from "node:assert/strict";
import { pointAt, project, region } from "../scripts/inspect.mjs";
const camera = {
  fx: 100,
  fy: 90,
  cx: 4,
  cy: 1,
  skew: 5,
  cameraToWorld: [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1],
};
test("skewed camera with roll and translation round trips", () => {
  const p = project(camera, pointAt(camera, 23, 12, 2));
  assert.ok(Math.abs(p.u - 23) < 1e-9 && Math.abs(p.v - 12) < 1e-9 && Math.abs(p.z - 2) < 1e-9);
});
test("separate two chairs by ROI, exclude occluded views and unsupported floor", () => {
  const view = {
    labels: ["chair"],
    semantic: new Uint16Array(24),
    calibration: camera,
    depth: new Float32Array(24).fill(2),
    valid: new Uint8Array(24).fill(1),
  };
  const obs = {
    size: { width: 8, height: 3 },
    views: [0, 1, 2].map((frame) => ({ frame })),
    alignment: "failed",
    frame: (k) => (k === 2 ? { ...view, depth: new Float32Array(24).fill(1) } : view),
  };
  const a = region(obs, 0, [0, 0, 3, 3], [], { label: "chair" }),
    b = region(obs, 0, [5, 0, 8, 3], [], { label: "chair" });
  assert.equal(a.samples, 9);
  assert.ok(b.center[1] > a.center[1]);
  assert.deepEqual(a.supportCandidates, []);
  assert.deepEqual(a.otherViews, [{ frame: 1, visibleFraction: 1, box: a.box }]);
  assert.equal(region(obs, 0, a.box, [], { label: "table" }).samples, 0);
  assert.throws(() => region(obs, 0, [0, 0, 9, 1], []));
});
