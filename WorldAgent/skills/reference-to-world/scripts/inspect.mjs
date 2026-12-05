import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readObservation, readJson } from "./observation.mjs";
import { writeRgb } from "./compare.mjs";

export function pointAt(camera, u, v, z) {
  const { fx, fy, cx, cy, skew, cameraToWorld: m } = camera;
  const y = ((v - cy) * z) / fy,
    x = ((u - cx) * z - skew * y) / fx;
  return [0, 1, 2].map((i) => m[i] * x - m[i + 4] * y - m[i + 8] * z + m[i + 12]);
}
export function project(camera, p) {
  const { cameraToWorld: m, fx, fy, skew, cx, cy } = camera;
  const [dx, dy, dz] = p.map((v, k) => v - m[12 + k]);
  const dot = (j) => m[j] * dx + m[j + 1] * dy + m[j + 2] * dz;
  const z = -dot(8),
    y = -dot(4);
  return { u: (fx * dot(0) + skew * y) / z + cx, v: (fy * y) / z + cy, z };
}
const quantile = (a, q) => a[Math.floor(q * (a.length - 1))];
const sorted = (a) => a.sort((x, y) => x - y);
function palette(label) {
  const h = (label * 2654435761) >>> 0;
  return [(h >>> 16) & 255, (h >>> 8) & 255, h & 255].map((v) => 40 + Math.round(0.8 * v));
}
function topView(obs, frames) {
  const points = [];
  for (const k of frames) {
    const f = obs.frame(k),
      { width: w, height: h } = obs.size;
    for (let v = 0; v < h; v += 6)
      for (let u = 0; u < w; u += 6) {
        const i = v * w + u;
        if (f.valid[i])
          points.push([pointAt(f.calibration, u, v, f.depth[i]), f.rgb.subarray(i * 3, i * 3 + 3)]);
      }
  }
  const size = { width: 480, height: 480 },
    data = Buffer.alloc(480 * 480 * 3, 25);
  if (!points.length) return { size, data, bounds: null };
  const xs = sorted(points.map(([p]) => p[0])),
    zs = sorted(points.map(([p]) => p[2]));
  const x0 = quantile(xs, 0.01),
    x1 = quantile(xs, 0.99),
    z0 = quantile(zs, 0.01),
    z1 = quantile(zs, 0.99);
  const step = Math.max(x1 - x0, z1 - z0, 1e-5) / 470;
  for (const [[x, , z], rgb] of points.sort((a, b) => a[0][1] - b[0][1])) {
    const u = Math.round((x - x0) / step) + 4,
      v = Math.round((z - z0) / step) + 4;
    if (u >= 0 && u < 479 && v >= 0 && v < 479) {
      data.set(rgb, 3 * (v * 480 + u));
      data.set(rgb, 3 * ((v + 1) * 480 + u));
    }
  }
  return { size, data, bounds: { left: x0 - 4 * step, top: z0 - 4 * step, unitsPerPixel: step } };
}
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
function planeBasis(n) {
  let u = [n[1], -n[0], 0];
  if (Math.hypot(...u) < 1e-6) u = [-n[2], 0, n[0]];
  const len = Math.hypot(...u);
  u = u.map((v) => v / len);
  return [u, [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]]];
}
function supports(planes, center, low, high) {
  const p = [center[0], low[1], center[2]];
  return planes
    .filter((s) => Math.abs(s.normal[1]) > 0.8)
    .map((s) => {
      const [u, v] = planeBasis(s.normal),
        d = p.map((x, i) => x - s.center[i]);
      const uv = [dot(d, u), dot(d, v)],
        bounds = [s.extent.u, s.extent.v];
      const outside = Math.hypot(...uv.map((x, i) => Math.max(bounds[i][0] - x, x - bounds[i][1], 0)));
      const verticalGap = dot(d, s.normal) / s.normal[1];
      return { id: s.id, outside, distance: Math.abs(verticalGap), verticalGap };
    })
    .filter(
      (s) =>
        s.outside <= Math.max(0.02, (high[0] - low[0]) * 0.25) &&
        s.verticalGap >= -0.02 &&
        s.distance <= Math.max(0.02, high[1] - low[1], high[0] - low[0], high[2] - low[2]),
    )
    .sort((a, b) => a.distance + a.outside - b.distance - b.outside)
    .slice(0, 3);
}
export function region(obs, frame, box, planes, { label, views = obs.views.map((v) => v.frame) } = {}) {
  const { width: w, height: h } = obs.size,
    ref = obs.frame(frame);
  if (
    box.length !== 4 ||
    !box.every(Number.isInteger) ||
    box[0] < 0 ||
    box[1] < 0 ||
    box[2] > w ||
    box[3] > h ||
    box[0] >= box[2] ||
    box[1] >= box[3]
  )
    throw Error("Invalid region in processed image coordinates");
  const pts = [],
    depths = [],
    counts = new Map();
  for (let v = box[1]; v < box[3]; v++)
    for (let u = box[0]; u < box[2]; u++) {
      const i = v * w + u,
        name = (ref.labels[ref.semantic[i]] ?? "unknown").trim();
      if (!ref.valid[i] || (label && label !== name)) continue;
      pts.push(pointAt(ref.calibration, u, v, ref.depth[i]));
      depths.push(ref.depth[i]);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  const result = {
    frame,
    box,
    label,
    samples: pts.length,
    units: obs.scale,
    classes: Object.fromEntries([...counts].sort((a, b) => b[1] - a[1])),
  };
  if (!pts.length) return { ...result, status: "insufficient evidence" };
  const cols = [0, 1, 2].map((i) => sorted(pts.map((p) => p[i]))),
    center = cols.map((a) => quantile(a, 0.5)),
    low = cols.map((a) => quantile(a, 0.02)),
    high = cols.map((a) => quantile(a, 0.98));
  let xx = 0,
    xz = 0,
    zz = 0;
  for (const p of pts) {
    const x = p[0] - center[0],
      z = p[2] - center[2];
    xx += x * x;
    xz += x * z;
    zz += z * z;
  }
  const yaw = 0.5 * Math.atan2(-2 * xz, xx - zz),
    c = Math.cos(yaw),
    s = Math.sin(yaw);
  const lengths = [
    [c, 0, -s],
    [0, 1, 0],
    [s, 0, c],
  ].map((axis) => {
    const d = sorted(pts.map((p) => dot(p, axis)));
    return quantile(d, 0.98) - quantile(d, 0.02);
  });
  const otherViews = [];
  for (const k of views) {
    if (k === frame) continue;
    const dst = obs.frame(k),
      us = [],
      vs = [];
    let total = 0;
    for (let i = 0; i < pts.length; i += Math.max(1, Math.ceil(pts.length / 256))) {
      const { u, v, z } = project(dst.calibration, pts[i]);
      total++;
      const x = Math.round(u),
        y = Math.round(v);
      if (z <= 0 || x < 0 || y < 0 || x >= w || y >= h) continue;
      const j = y * w + x;
      if (dst.valid[j] && Math.abs(dst.depth[j] / z - 1) < 0.05) {
        us.push(x + 0);
        vs.push(y + 0);
      }
    }
    if (us.length >= Math.min(3, total))
      otherViews.push({
        frame: k,
        visibleFraction: us.length / total,
        box: [Math.min(...us), Math.min(...vs), Math.max(...us) + 1, Math.max(...vs) + 1],
      });
  }
  sorted(depths);
  return {
    ...result,
    depth: [quantile(depths, 0.02), quantile(depths, 0.98)],
    center,
    visibleBounds: [low, high],
    visibleDimensions: lengths,
    yawRadians: yaw,
    supportCandidates: obs.alignment === "ok" ? supports(planes, center, low, high) : [],
    otherViews: otherViews.sort((a, b) => b.visibleFraction - a.visibleFraction),
  };
}

export async function inspect(dir, out, { frame, box, label, views } = {}) {
  const obs = await readObservation(dir),
    { planes } = await readJson(dir, "structures.json");
  const { width: w, height: h } = obs.size;
  const chosen = views ?? obs.views.map((v) => v.frame);
  if (
    !chosen.length ||
    chosen.some((i) => !Number.isInteger(i) || !obs.views[i]) ||
    new Set(chosen).size !== chosen.length
  )
    throw Error("Invalid view selection");
  await mkdir(out, { recursive: true });
  let result;
  if (frame === undefined) {
    if (box || label) throw Error("A region requires a frame");
    const picks = chosen.filter((_, i) => i % Math.ceil(chosen.length / 8) === 0);
    const thumbW = Math.min(252, w),
      thumbH = Math.round((h * thumbW) / w),
      cols = Math.min(picks.length, 4);
    const size = { width: thumbW * cols, height: Math.ceil(picks.length / cols) * thumbH },
      rgb = Buffer.alloc(size.width * size.height * 3);
    picks.forEach((k, index) => {
      const ref = obs.frame(k);
      for (let y = 0; y < thumbH; y++)
        for (let x = 0; x < thumbW; x++) {
          const i = 3 * (Math.floor((y * h) / thumbH) * w + Math.floor((x * w) / thumbW)),
            j = 3 * ((Math.floor(index / cols) * thumbH + y) * size.width + (index % cols) * thumbW + x);
          rgb.set(ref.rgb.subarray(i, i + 3), j);
        }
    });
    await writeRgb(join(out, "overview.png"), size, rgb);
    const top = topView(obs, chosen);
    await writeRgb(join(out, "top.png"), top.size, top.data);
    result = {
      observationId: obs.id,
      scale: obs.scale,
      alignment: obs.alignment,
      coordinates: obs.coordinateSystem,
      size: obs.size,
      overviewFrames: picks,
      topView: top.bounds,
      planes: planes.map(({ id, category, center, normal, extent, inlier_count }) => ({
        id,
        category,
        center,
        normal,
        extent,
        inlier_count,
      })),
    };
  } else {
    if (!chosen.includes(frame)) throw Error("Frame outside selected views");
    const ref = obs.frame(frame),
      bounds = box ?? [0, 0, w, h];
    if (label && !box) throw Error("Specify a region for a label");
    result = box
      ? region(obs, frame, box, planes, { label, views: chosen })
      : { frame, calibration: ref.calibration, labels: ref.labels };
    const [x0, y0, x1, y1] = bounds,
      size = { width: x1 - x0, height: y1 - y0 },
      n = size.width * size.height;
    const rgb = Buffer.alloc(n * 3),
      semantic = Buffer.alloc(n * 3),
      depth = Buffer.alloc(n * 3);
    const zs = ref.depth.filter((v, i) => ref.valid[i]).sort(),
      far = quantile(zs, 0.98);
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const i = y * w + x,
          j = 3 * ((y - y0) * size.width + x - x0);
        rgb.set(ref.rgb.subarray(i * 3, i * 3 + 3), j);
        semantic.set(palette(ref.semantic[i]), j);
        if (ref.valid[i]) depth.fill(Math.round(255 - 230 * Math.min(1, ref.depth[i] / far)), j, j + 3);
      }
    for (const [name, data] of Object.entries({ rgb, depth, semantic }))
      await writeRgb(join(out, name + ".png"), size, data);
    result = { observationId: obs.id, scale: obs.scale, alignment: obs.alignment, ...result };
  }
  await writeFile(join(out, "inspection.json"), JSON.stringify(result, null, 2), { flag: "wx" });
  return result;
}
if (import.meta.main) {
  const {
    values,
    positionals: [dir, out],
  } = parseArgs({
    allowPositionals: true,
    options: {
      frame: { type: "string" },
      roi: { type: "string" },
      label: { type: "string" },
      views: { type: "string" },
    },
  });
  if (!out)
    throw Error(
      "Usage: node inspect.mjs <bundle> <new-output-dir> [--frame N --roi x0,y0,x1,y1 --label chair --views 0,5,10]",
    );
  console.log(
    JSON.stringify(
      await inspect(dir, out, {
        frame: values.frame === undefined ? undefined : Number(values.frame),
        box: values.roi?.split(",").map(Number),
        label: values.label,
        views: values.views?.split(",").map(Number),
      }),
    ),
  );
}
