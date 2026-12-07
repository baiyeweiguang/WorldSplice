import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Matrix4, Vector3 } from "three";
import { calibration, readJson, registration } from "../scripts/observation.mjs";
import { compareFrame } from "../scripts/compare.mjs";
import { makeCalibratedCamera } from "../../../../WorldEngine/src/calibrated-camera.ts";
import { defaultCaptureBrowser, withWorldPage } from "../../../../WorldEngine/src/cli/world-page.ts";
import { seedGame } from "../../../../WorldEngine/src/cli/seed-game.ts";

const size = { width: 101, height: 75 };
const K = [
  [88, 15, 30],
  [0, 65, 45],
  [0, 0, 1],
];
// A translated camera with a 90 degree roll, looking into world -Z.
const E = [
  [0, 1, 0, -2],
  [1, 0, 0, -1],
  [0, 0, -1, 3],
  [0, 0, 0, 1],
];
const c = calibration({ K, world_to_camera: E }, 0.1, 12);
const camera = makeCalibratedCamera(c, size);

test("projection agrees with integer-centered OpenCV coordinates", () => {
  const world = new Matrix4().set(...E.flat()).invert();
  for (const [u, v, Z] of [
    [0, 0, 0.25],
    [100, 74, 9],
    [30.5, 61, 3],
  ]) {
    const Y = ((v - 45) * Z) / 65;
    const p = new Vector3(((u - 30) * Z - 15 * Y) / 88, Y, Z).applyMatrix4(world).project(camera);
    assert.ok(Math.abs(((p.x + 1) * size.width) / 2 - 0.5 - u) < 1e-8);
    assert.ok(Math.abs(((1 - p.y) * size.height) / 2 - 0.5 - v) < 1e-8);
  }
  assert.throws(() => makeCalibratedCamera({ ...c, cameraToWorld: Array(16).fill(1) }, size));
});

test("observation registration preserves camera rays, depth units and support footprint", () => {
  const scale = 1.7, yaw = 0.68, translation = [4, 1, -3];
  const align = registration({scale, yaw, translation});
  const mapped = align.camera(c);
  const worldPoint = new Vector3(.3, .8, -1.2);
  const rotate = v => v.clone().applyAxisAngle(new Vector3(0, 1, 0), yaw);
  const mapPoint = v => rotate(v).multiplyScalar(scale).add(new Vector3(...translation));
  const oldNDC = worldPoint.clone().project(camera);
  const newNDC = mapPoint(worldPoint).project(makeCalibratedCamera(mapped, size));
  assert.ok(oldNDC.distanceTo(newNDC) < 1e-8);
  assert.equal(mapped.near, c.near * scale);
  assert.equal(mapped.far, c.far * scale);
  const plane = align.plane({center:[0,1,0], normal:[0,1,0], plane:[0,1,0,-1],
    extent:{u:[-1,1],v:[-.5,.5],size:[2,1]}});
  assert.ok(Math.abs(plane.plane[3] + plane.center[1]) < 1e-8);
  assert.deepEqual(plane.extent.u, [-scale, scale]);
  assert.ok(new Vector3(...plane.basis[0]).distanceTo(rotate(new Vector3(1,0,0))) < 1e-8);
  assert.throws(() => registration({scale:0, yaw, translation}));
});

test("browser places a marker at the calibrated pixel and preserves the player frame", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "reference-projection-"));
  const dir = tmp.path;
  await mkdir(join(dir, "game"));
  // Center maps to CV (0.5,-0.4,2), pixel (49,32). Subpixel marker catches half-pixel errors.
  await writeFile(
    join(dir, "game/client.ts"),
    `import {Mesh,PlaneGeometry,MeshBasicMaterial} from 'three';
import type {WorldClient} from '@worldsplice/client';
export default {mount(api){
  const root=new Mesh(new PlaneGeometry(.023,.018),new MeshBasicMaterial({color:0xff0000}));
  root.position.set(.6,2.5,1);
  api.scene.add(root);api.registerEntity({id:'marker',root,semanticClass:'marker'});
  return {syncScene(){},step(){},observe(){return {game:{}}}};
}} satisfies WorldClient;`,
  );
  const seed = await readJson(
    resolve(import.meta.dirname, "../../../../WorldEngine/examples"),
    "world-seed.json",
  );
  const state = await seedGame(dir, { ...seed, entities: [] });
  await withWorldPage(state.worldId, dir, defaultCaptureBrowser, async (page) => {
    const { before, after, result, initial, final } = await page.evaluate(
      async ({ state, size, c }) => {
        const session = window.worldCapture;
        await session.initialize(state, size);
        await session.advance(3);
        const initial = session.snapshot();
        const channels = ["rgb", "depth", "semantic"];
        const before = await session.named(0, channels);
        const result = await session.named(0, channels, c);
        const after = await session.named(0, channels);
        return { initial, final: session.snapshot(), before, after, result };
      },
      { state, size, c },
    );
    assert.deepEqual(after, before);
    assert.deepEqual(initial, final);
    assert.equal(result.tick, before.tick);
    const pixels = Buffer.from(result.channels.semantic, "base64");
    const index = 32 * 101 + 49;
    assert.equal(result.semanticGroups[pixels.readUInt16BE(index * 2) - 2], "marker");
    assert.equal(pixels.filter((x) => x > 0).length, 1);
    const rgb = Buffer.from(result.channels.rgb, "base64");
    assert.deepEqual([...rgb.subarray(index * 3, index * 3 + 3)], [255, 0, 0]);
    const depth = Buffer.from(result.channels.depth, "base64");
    assert.ok(Math.abs(0.1 + (11.9 * depth.readUInt16BE(index * 3)) / 65535 - 2) < 11.9 / 65535);
    const ref = { calibration: c, depth: new Float32Array(7575).fill(2), valid: new Uint8Array(7575) };
    ref.valid[index] = ref.valid[index + 1] = 1;
    const capture = { ...result, calibration: c };
    const stats = () => compareFrame(size, ref, capture, depth, pixels).stats;
    assert.equal(stats().matched, 1);
    assert.deepEqual(stats().missingRegions, [{ pixels: 1, box: [50, 32, 51, 33] }]);
    ref.depth[index] = 3;
    assert.equal(stats().entities.marker.conflict, 1);
    assert.throws(
      () => compareFrame(size, { ...ref, calibration: { ...c, cx: c.cx + 1 } }, capture, depth, pixels),
      /camera/,
    );
  });
});
