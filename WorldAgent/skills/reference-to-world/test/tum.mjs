import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { captureViews } from "../../../../WorldEngine/src/cli/capture-views.ts";
import { defaultCaptureBrowser } from "../../../../WorldEngine/src/cli/world-page.ts";
import { seedGame } from "../../../../WorldEngine/src/cli/seed-game.ts";
import { WorldPublisher } from "../../../../WorldEngine/src/world/publisher.ts";
import { readJson, readObservation } from "../scripts/observation.mjs";
import { compare } from "../scripts/compare.mjs";

const root = resolve(import.meta.dirname, "../../../..");
const engine = join(root, "WorldEngine");
const requireEngine = createRequire(join(engine, "package.json"));
const { chromium } = requireEngine("playwright-core");
const { build } = requireEngine("esbuild");

async function checkCloud(path, obs, out) {
  const { outputFiles } = await build({
    stdin: {
      contents: `export {createReferenceScene} from './WorldAgent/skills/reference-to-world/scripts/reference-scene.mjs';
      export {makeCalibratedCamera} from './WorldEngine/src/calibrated-camera.ts';`,
      resolveDir: root,
    },
    alias: {
      three: join(engine, "node_modules/three"),
      "three/addons/loaders/PLYLoader.js": join(
        engine,
        "node_modules/three/examples/jsm/loaders/PLYLoader.js",
      ),
    },
    globalName: "inspection",
    bundle: true,
    write: false,
    format: "iife",
  });
  const browser = await chromium.launch({ channel: defaultCaptureBrowser, headless: true });
  const errors = [];
  let valid = 0;
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: outputFiles[0].text });
    const points = await page.evaluate(
      (b64) => {
        const bytes = Uint8Array.from(atob(b64), (s) => s.charCodeAt(0));
        window.cloud = inspection.createReferenceScene(bytes.buffer);
        return cloud.pointCount;
      },
      (await readFile(join(path, "static_cloud.ply"))).toString("base64"),
    );
    assert.equal(points, 352172);
    await mkdir(out);
    for (const { frame, calibration } of obs.views) {
      const { image, b64 } = await page.evaluate(
        ({ size, calibration }) => {
          const camera = inspection.makeCalibratedCamera(calibration, size);
          const { image, depth } = cloud.capture(camera, size);
          let binary = "";
          for (let i = 0; i < depth.length; i += 32768)
            binary += String.fromCharCode(...depth.subarray(i, i + 32768));
          return { image, b64: btoa(binary) };
        },
        { size: obs.size, calibration },
      );
      await writeFile(join(out, frame + ".png"), Buffer.from(image.split(",")[1], "base64"));
      const { near, far } = calibration;
      const ref = obs.frame(frame);
      const data = Buffer.from(b64, "base64");
      for (let i = 0; i < ref.depth.length; i++) {
        if (!ref.valid[i]) continue;
        valid++;
        if (!data[3 * i + 2]) continue;
        const z = near + (data.readUInt16BE(3 * i) * (far - near)) / 65535;
        errors.push(Math.abs(z / ref.depth[i] - 1));
      }
    }
    await page.evaluate(() => cloud.dispose());
    const sorted = Float32Array.from(errors).sort();
    const result = {
      points,
      frames: obs.views.length,
      valid,
      hits: errors.length,
      coverage: errors.length / valid,
      median: sorted[Math.floor(sorted.length * 0.5)],
      p90: sorted[Math.floor(sorted.length * 0.9)],
    };
    console.log("PLY", result);
    assert.ok(result.coverage > 0.68 && result.median < 0.02 && result.p90 < 0.2);
    return result;
  } finally {
    await browser.close();
  }
}

const [bundle, output] = process.argv.slice(2);
if (!output) throw Error("Usage: node tum.mjs <TUM observation package> <new-output-directory>");
const out = resolve(output),
  path = resolve(bundle);
const obs = await readObservation(path);
assert.equal(obs.id, "19d20f589cce");
assert.equal(obs.views.length, 16);
assert.equal(obs.scale, "relative");
assert.equal(obs.alignment, "ok");
await mkdir(dirname(out), { recursive: true });
await mkdir(out);
const cloud = await checkCloud(path, obs, join(out, "cloud"));
const workspace = join(out, "office");
const source = await readFile(new URL("./desk.ts", import.meta.url), "utf8");
const entry = "game/client.ts";
await mkdir(join(workspace, "game"), { recursive: true });
await writeFile(join(workspace, entry), source);
const seed = await readJson(join(engine, "examples"), "world-seed.json");
const publisher = new WorldPublisher(workspace, join(out, "patches"));
await publisher.initialize(() => seedGame(workspace, { ...seed, worldId: "office", entities: [] }));
const base = await publisher.current();
const states = {};
const request = { size: obs.size, views: obs.views };
const variants = {
  placed: source,
  moved: source.replace("const offset = [0, 0, 0]", "const offset = [-.03, .09, .13]"),
  deleted: source.replace("const showDie = true", "const showDie = false"),
  restored: source,
};
// Independently selected interior pixels of the yellow die in processed RGB frame 5.
const roi = [206, 271, 245, 310];
for (const [state, code] of Object.entries(variants)) {
  await writeFile(join(workspace, entry), code);
  const dir = join(out, state),
    capture = join(dir, "capture");
  const index = await captureViews(workspace, request, capture, [entry]);
  assert.equal(index.tick, base.tick);
  assert.deepEqual(await publisher.current(), base);
  const all = await compare(obs, capture, join(dir, "all"), { feedback: true });
  const local = await compare(obs, capture, join(dir, "roi"), { frame: 5, roi });
  let conflict = 0,
    visible = 0,
    matched = 0;
  for (const frame of all.frames) {
    const die = frame.entities["yellow-die"];
    if (die) {
      conflict += die.conflict;
      visible += die.visible;
      matched += die.matched;
    }
  }
  const score = all.feedback.entities["yellow-die"];
  assert.equal(score?.valid ?? 0, visible);
  assert.equal(score?.matched ?? 0, matched);
  assert.equal(score?.tooNear ?? 0, conflict);
  const assigned = Object.values(all.feedback.entities).reduce((s, v) => s + v.valid, 0);
  assert.equal(assigned + all.feedback.unassigned.valid, all.totals.valid);
  if (visible) assert.ok((await readFile(join(dir, "all", score.diagnostic.image))).length);
  states[state] = { roi: local.totals, conflict, visible, matched, entry: index.entry };
  console.log(state, states[state]);
  if (state === "deleted") {
    assert.equal(visible, 0);
    // Check localization without supplying a region to the detector.
    const missing = all.frames[5].missingRegions.find(
      ({ box: [x0, y0, x1, y1] }) =>
        x0 <= roi[0] && y0 <= roi[1] && x1 >= roi[2] && y1 >= roi[3] && x1 - x0 < 95 && y1 - y0 < 95,
    );
    assert.ok(missing, "Expected a localized missing region around the die");
    states[state].detectedRegion = missing;
    assert.ok(local.frames[0].missingRegions[0].pixels > 0.8 * local.totals.valid);
  }
}
const { placed, moved, deleted, restored } = states;
assert.ok(placed.roi.matched > 0.8 * placed.roi.valid && placed.matched > 0.65 * placed.visible);
assert.ok(moved.conflict > 0.7 * moved.visible && moved.conflict > placed.conflict);
assert.ok(deleted.roi.missing > 0.8 * deleted.roi.valid);
assert.deepEqual(restored, placed);
await writeFile(
  join(out, "summary.json"),
  JSON.stringify({ observation: obs.id, cloud, roi, states }, null, 2),
);
