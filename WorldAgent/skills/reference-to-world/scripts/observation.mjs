import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { rigidFromRows, openCVViewToGraphicsPose } from "../../../../WorldEngine/src/coordinates/index.ts";
import { unzipSync } from "fflate";
import { parse } from "npyjs";

export const readJson = async (dir, name) => JSON.parse(await readFile(join(dir, name), "utf8"));

export function calibration({ K, world_to_camera: E }, near, far) {
  function matrix(a, n) {
    return (
      Array.isArray(a) &&
      a.length === n &&
      a.every((row) => Array.isArray(row) && row.length === n && row.every(Number.isFinite))
    );
  }
  if (
    !matrix(K, 3) ||
    !matrix(E, 4) ||
    K[0][0] <= 0 ||
    K[1][1] <= 0 ||
    K[1][0] !== 0 ||
    K[2].join() !== "0,0,1" ||
    E[3].join() !== "0,0,0,1"
  ) {
    throw Error("Invalid OpenCV calibration");
  }
  // E already maps aligned world coordinates into the OpenCV camera.
  return {
    cameraToWorld: openCVViewToGraphicsPose(rigidFromRows(E)),
    fx: K[0][0],
    fy: K[1][1],
    cx: K[0][2],
    cy: K[1][2],
    skew: K[0][1],
    near,
    far,
  };
}

function tensor(bytes, dtype, shape) {
  if (!bytes) throw Error("Missing observation tensor");
  const {
    data,
    shape: actual,
    dtype: type,
    fortranOrder,
  } = parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  if (
    fortranOrder ||
    type !== dtype ||
    actual.join() !== shape.join() ||
    data.length !== shape.reduce((a, b) => a * b)
  )
    throw Error("Invalid tensor: expected " + dtype + " " + shape);
  return data;
}

export async function readObservation(dir) {
  const meta = await readJson(dir, "manifest.json");
  const { cameras, width, height } = await readJson(dir, "cameras.json");
  const transforms = await readJson(dir, "transforms.json");
  const labels = await readJson(dir, "labels.json");
  const structures = await readJson(dir, "structures.json").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return { planes: [] };
  });
  const n = cameras.length,
    count = width * height,
    shape = [n, height, width];
  if (
    meta.schema_version !== "1.0" ||
    !meta.observation_id ||
    transforms.scale_type !== meta.scale ||
    meta.keyframes.count !== n ||
    meta.keyframes.resolution.join() !== [height, width].join() ||
    !shape.every((x) => Number.isSafeInteger(x) && x > 0) ||
    n > 128 ||
    count > 1048576 ||
    cameras.some((c, i) => c.frame !== i || c.timestamp !== meta.keyframes.timestamps[i])
  ) {
    throw Error("Inconsistent observation metadata");
  }
  const channels = ["depth.npy", "conf.npy", "processed_images.npy"];
  const fields = unzipSync(await readFile(join(dir, "geometry.npz")), {
    filter: (f) => channels.includes(f.name) && f.originalSize <= 4 * count * n + 4096,
  });
  const depths = tensor(fields[channels[0]], "f4", shape);
  const conf = tensor(fields[channels[1]], "f4", shape);
  const rgb = tensor(fields[channels[2]], "u1", [...shape, 3]);
  const semantic = tensor(await readFile(join(dir, "semantic.npy")), "u2", shape);
  let min = Infinity,
    max = 0;
  for (const z of depths)
    if (Number.isFinite(z) && z > 0) {
      min = Math.min(min, z);
      max = Math.max(max, z);
    }
  if (!max) throw Error("No valid depth");
  const size = { width, height };
  const views = cameras.map((c) => ({ frame: c.frame, calibration: calibration(c, min / 10, max * 2) }));
  const frameCache = new Map();
  function frame(index) {
    if (frameCache.has(index)) return frameCache.get(index);
    if (!Number.isInteger(index) || !views[index]) throw Error("Unknown frame " + index);
    const start = index * count,
      end = start + count;
    const depth = depths.subarray(start, end);
    const confidence = conf.subarray(start, end);
    const sorted = confidence.filter((v) => Number.isFinite(v) && v > 0).sort();
    // Match the fusion filter on varying confidence. Accept a constant positive
    // map when the estimator supplies no confidence head.
    const cutoff = sorted[0] === sorted.at(-1) ? 0 : sorted[Math.floor(0.3 * (sorted.length - 1))];
    const valid = Uint8Array.from(
      depth,
      (z, i) =>
        z > 0 &&
        Number.isFinite(z) &&
        Number.isFinite(confidence[i]) &&
        confidence[i] > cutoff &&
        labels[semantic[start + i]] !== "person",
    );
    const result = {
      confidence,
      depth,
      valid,
      labels,
      semantic: semantic.subarray(start, end),
      rgb: rgb.subarray(start * 3, end * 3),
      ...views[index],
    };
    frameCache.set(index, result);
    return result;
  }
  return {
    id: meta.observation_id,
    scale: meta.scale,
    coordinateSystem: meta.coordinate_system,
    alignment: transforms.gravity_alignment.status,
    planes: transforms.gravity_alignment.status === "ok" ? structures.planes : [],
    size,
    views,
    frame,
  };
}

if (import.meta.main) {
  const {
    positionals: [path, output],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      navigation: { type: "boolean" },
      views: { type: "string" },
      module: { type: "string", multiple: true },
    },
  });
  if (!output) throw Error("Usage: node observation.mjs <package-dir> <cameras-output.json>");
  const { size, views } = await readObservation(path);
  const ids = values.views?.split(",").map(Number);
  if (ids && (new Set(ids).size !== ids.length || ids.some((i) => !Number.isInteger(i) || !views[i])))
    throw Error("Invalid views");
  await writeFile(
    output,
    JSON.stringify({
      size,
      views: ids ? ids.map((i) => views[i]) : views,
      navigation: values.navigation,
      modules: values.module,
    }),
    { flag: "wx" },
  );
}
