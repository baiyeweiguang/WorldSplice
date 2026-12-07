import { copyFile, mkdir, mkdtempDisposable, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { semanticCoverage } from "./semantic-coverage.mjs";
import { depthFeedback } from "./depth-feedback.mjs";
import png from "pngjs";
import { invertRigid, webGLProjection } from "../../../../WorldEngine/src/coordinates/index.ts";
import { readJson, readObservation } from "./observation.mjs";

export async function writeRgb(path, size, rgb) {
  await writeFile(
    path,
    png.PNG.sync.write({ ...size, data: Buffer.from(rgb) }, { inputColorType: 2, colorType: 2 }),
    { flag: "wx" },
  );
}

function assertProjection({ projection, calibration: actual }, ref, { width: w, height: h }) {
  const { near, far } = actual;
  const view = invertRigid(ref.cameraToWorld);
  const P = webGLProjection({ ...ref, near, far }, { width: w, height: h });
  const close = (a, b) =>
    a?.length === b.length &&
    b.every((v, i) => Number.isFinite(a[i]) && Math.abs(v - a[i]) <= 1e-6 * Math.max(1, Math.abs(v)));
  if (
    !(near > 0 && far > near) ||
    !close(projection.view, view) ||
    !close(projection.projection, P) ||
    !close(projection.viewport, [0, 0, w, h])
  )
    throw Error("Captured camera does not match reference");
}

// Four-connected regions in image coordinates, with exclusive right and bottom bounds.
function missingRegions(mask, w) {
  const stack = new Int32Array(mask.length),
    regions = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start]) continue;
    let top = 1,
      pixels = 0,
      x0 = w,
      y0 = mask.length / w,
      x1 = 0,
      y1 = 0;
    stack[0] = start;
    mask[start] = 0;
    while (top) {
      const i = stack[--top],
        x = i % w,
        y = Math.floor(i / w);
      pixels++;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
      for (const j of [x ? i - 1 : -1, x + 1 < w ? i + 1 : -1, i - w, i + w]) {
        if (mask[j]) {
          mask[j] = 0;
          stack[top++] = j;
        }
      }
    }
    regions.push({ pixels, box: [x0, y0, x1, y1] });
  }
  return regions.sort((a, b) => b.pixels - a.pixels).slice(0, 10);
}

function totals() {
  return { valid: 0, matched: 0, conflict: 0, missing: 0 };
}

export function compareFrame(size, ref, capture, depth, ids, tolerance = 0.05, roi, pixel) {
  const { width: w, height: h } = size,
    n = w * h;
  const [x0, y0, x1, y1] = roi ?? [0, 0, w, h];
  if (
    ![x0, y0, x1, y1].every(Number.isInteger) ||
    x0 < 0 ||
    y0 < 0 ||
    x1 > w ||
    y1 > h ||
    x0 >= x1 ||
    y0 >= y1 ||
    (roi && roi.length !== 4)
  )
    throw Error("Invalid region");
  if (!(Number.isFinite(tolerance) && tolerance > 0 && tolerance < 1)) throw Error("Invalid tolerance");
  if (depth.length !== 3 * n || ids.length !== 2 * n) throw Error("Invalid channel size");
  assertProjection(capture, ref.calibration, size);
  const { near, far } = capture.calibration;
  const heat = Buffer.alloc(n * 3),
    missing = new Uint8Array(n);
  const observed = Buffer.alloc(n * 3),
    rendered = Buffer.alloc(n * 3);
  const counts = totals(),
    entities = Object.create(null);
  const shades = { matched: [53, 148, 112], conflict: [239, 74, 52], missing: [66, 142, 228] };
  let max = 0;
  for (let i = 0; i < n; i++) if (ref.valid[i]) max = Math.max(max, ref.depth[i]);
  const gray = (z) => Math.round(255 - 220 * Math.min(1, z / max));
  for (let i = 0; i < n; i++) {
    const j = i * 3,
      index = ids[2 * i] * 256 + ids[2 * i + 1],
      hit = depth[j + 2] !== 0;
    const id = capture.semanticGroups[index - 2];
    if ((index >= 2 && !id) || hit !== (index !== 0)) throw Error("Inconsistent semantic channel");
    const z = near + ((depth[j] * 256 + depth[j + 1]) * (far - near)) / 65535;
    const r = ref.depth[i];
    if (hit) rendered.fill(gray(z), j, j + 3);
    if (ref.valid[i]) observed.fill(gray(r), j, j + 3);
    const x = i % w,
      y = Math.floor(i / w);
    if (x < x0 || x >= x1 || y < y0 || y >= y1 || !ref.valid[i]) continue;
    if (r < near || r > far) throw Error("Reference surface outside clipping interval");
    const error = (z - r) / r;
    const status = !hit || error > tolerance ? "missing" : error < -tolerance ? "conflict" : "matched";
    pixel?.(i, id, hit, error, status);
    counts.valid++;
    counts[status]++;
    if (status === "missing") missing[i] = 1;
    if (id) {
      const entity = (entities[id] ??= { visible: 0, conflict: 0, matched: 0 });
      entity.visible++;
      if (status !== "missing") entity[status]++;
    }
    heat.set(shades[status], j);
  }
  return {
    stats: {
      ...counts,
      coverage: counts.valid ? counts.matched / counts.valid : null,
      entities,
      missingRegions: missingRegions(missing, w),
    },
    images: { error: heat, referenceDepth: observed, currentDepth: rendered },
  };
}

export async function compare(
  observation,
  dir,
  output,
  { tolerance = 0.05, frame, roi, feedback, selected } = {},
) {
  const index = await readJson(dir, "capture.json");
  const { width, height } = observation.size;
  if (index.size.width !== width || index.size.height !== height) throw Error("Image grid mismatch");
  const captures = index.frames.filter(
    (item) => (frame === undefined || item.frame === frame) && (!selected || selected.includes(item.frame)),
  );
  if (!captures.length || new Set(captures.map((v) => v.frame)).size !== captures.length)
    throw Error("Invalid frame selection");
  if (roi && captures.length !== 1) throw Error("Select one frame for a pixel region");
  if (selected && captures.length !== selected.length) throw Error("Missing selected capture");
  const scores = feedback ? depthFeedback() : null;
  const withClasses = captures.filter(c => c.semanticClasses).length;
  if (withClasses && withClasses !== captures.length) throw Error("Incomplete semantic class metadata");
  const semantic = scores && withClasses ? semanticCoverage(observation.size, observation.planes ?? [],
    join(dirname(output), ".semantic-cache"), roi) : null;
  captures.sort((a,b) => a.frame-b.frame);
  const report = {
    observationId: observation.id,
    scale: observation.scale,
    alignment: observation.alignment,
    registration: observation.registration,
    worldId: index.worldId,
    revision: index.revision,
    baseRevision: index.baseRevision,
    candidate: index.candidate,
    entry: index.entry,
    tick: index.tick,
    navigation: index.navigation,
    tolerance,
    roi,
    frames: [],
    totals: totals(),
  };
  await mkdir(dirname(output), { recursive: true });
  await using pending = await mkdtempDisposable(join(dirname(output), ".compare-"));
  for (const capture of captures) {
    const ref = observation.frame(capture.frame);
    const [depth, ids, rgb] = await Promise.all(
      ["depth", "semantic", "rgb"].map((channel) => readFile(join(dir, capture.frame + "." + channel))),
    );
    if (rgb.length !== width * height * 3) throw Error("Invalid RGB channel");
    const metrics = scores?.start(observation.size, capture.semanticGroups, ref, rgb);
    const depthMatches = semantic ? new Uint8Array(width * height) : null;
    const { stats, images } = compareFrame(
      observation.size,
      ref,
      capture,
      depth,
      ids,
      tolerance,
      roi,
      !metrics && !semantic ? undefined : (i,id,hit,error,status) => {
        if (depthMatches && status === "matched") depthMatches[i] = 1;
        metrics?.pixel(i,id,hit,error,status);
      },
    );
    if (semantic) images.semanticCoverage = await semantic.frame(ref,capture,ids,depthMatches);
    if (metrics) stats.feedback = await metrics.finish(capture.frame, images, pending.path, writeRgb);
    report.frames.push({ frame: capture.frame, ...stats });
    for (const key in report.totals) report.totals[key] += stats[key];
    for (const [name, data] of Object.entries({ reference: ref.rgb, current: rgb, ...images })) {
      await writeRgb(join(pending.path, capture.frame + "-" + name + ".png"), observation.size, data);
    }
  }
  if (scores) {
    report.feedback = scores.finish();
    if (semantic) report.semanticCoverage = semantic.finish();
    // Preserve the executable draft for later evaluation of the exact same geometry.
    try {
      await copyFile(join(dir, "snapshot.json"), join(pending.path, "snapshot.json"));
      report.snapshot = "snapshot.json";
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  await writeFile(join(pending.path, "report.json"), JSON.stringify(report, null, 2), { flag: "wx" });
  await rename(pending.path, output);
  return report;
}

if (import.meta.main) {
  const {
    positionals: [bundle, capture, out],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: { alignment: { type: "string" }, frame: { type: "string" }, roi: { type: "string" }, tolerance: { type: "string" } },
  });
  if (!out)
    throw Error("Usage: node compare.mjs <observations> <capture> <output> [--frame N --roi x0,y0,x1,y1]");
  const result = await compare(await readObservation(bundle, values.alignment), capture, out, {
    frame: values.frame === undefined ? undefined : Number(values.frame),
    roi: values.roi?.split(",").map(Number),
    tolerance: Number(values.tolerance ?? 0.05),
  });
  console.log(JSON.stringify(result.totals));
}
