// Extract a restricted working set. Shared camera calibration is inherited from the original inference.
import { mkdir, mkdtempDisposable, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { dump } from "npyjs";
import { zipSync } from "fflate";
import { readObservation, readJson } from "./observation.mjs";

export async function authoringSet(bundle, out, ids) {
  const obs = await readObservation(bundle);
  if (
    !ids.length ||
    new Set(ids).size !== ids.length ||
    ids.some((i) => !Number.isInteger(i) || !obs.views[i])
  )
    throw Error("Invalid view selection");
  const frames = ids.map((i) => obs.frame(i));
  const { width, height } = obs.size,
    shape = [ids.length, height, width];
  function tensor(key) {
    const sample = frames[0][key],
      data = new sample.constructor(sample.length * ids.length);
    frames.forEach((f, k) => data.set(f[key], k * sample.length));
    return new Uint8Array(dump(data, key === "rgb" ? [...shape, 3] : shape));
  }
  const original = await readJson(bundle, "cameras.json");
  const cameras = ids.map((i, frame) => ({ ...original.cameras[i], frame }));
  const id = createHash("sha256")
    .update(JSON.stringify([obs.id, ids]))
    .digest("hex")
    .slice(0, 12);
  const manifest = {
    schema_version: "1.0",
    observation_id: id,
    sourceObservation: obs.id,
    sourceFrames: ids,
    purpose: "restricted-authoring",
    scale: obs.scale,
    coordinate_system: obs.coordinateSystem,
    keyframes: {
      count: ids.length,
      resolution: [height, width],
      timestamps: cameras.map((c) => c.timestamp),
    },
  };
  await mkdir(dirname(out), { recursive: true });
  await using tmp = await mkdtempDisposable(join(dirname(out), ".subset-"));
  const write = (name, data) => writeFile(join(tmp.path, name), data);
  await write(
    "geometry.npz",
    zipSync(
      {
        "depth.npy": tensor("depth"),
        "conf.npy": tensor("confidence"),
        "processed_images.npy": tensor("rgb"),
      },
      { level: 1 },
    ),
  );
  await write("semantic.npy", tensor("semantic"));
  for (const [name, data] of Object.entries({
    manifest,
    cameras: { width, height, cameras },
    structures: { planes: [] },
    labels: frames[0].labels,
    transforms: { scale_type: obs.scale, gravity_alignment: { status: obs.alignment } },
  }))
    await write(name + ".json", JSON.stringify(data));
  await readObservation(tmp.path);
  await rename(tmp.path, out);
  return manifest;
}
if (import.meta.main) {
  const [bundle, out, list] = process.argv.slice(2);
  if (!list) throw Error("node authoring-set.mjs <bundle> <fresh-output> <comma-separated frame IDs>");
  console.log(await authoringSet(bundle, out, list.split(",").map(Number)));
}
