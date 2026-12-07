import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pixelMapping } from "../../../../WorldEngine/src/coordinates/index.ts";
import { supports } from "./support-planes.mjs";

// These are compatible visible surfaces, not inferred identities or instance counts.
const families = [
  ["chair", "swivel chair", "armchair"],
  ["sofa", "couch"],
  ["desk", "table"],
  ["cup", "glass", "goblet", "mug", "teacup"],
  ["dish", "tray", "plate", "saucer"],
  ["book", "binder", "paperback", "magazine"],
  ["ashcan", "bin", "wastebasket"],
  ["ball", "globe"],
  ["wall", "partition"],
  ["cabinet", "cupboard"],
  ["painting", "picture", "poster"],
  ["monitor", "screen", "television"],
];
const alias = new Map(families.flatMap((group) => group.map((word) => [word, group[0]])));
const normalize = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[-_]/g, " ")
    .trim();
const family = (s) => alias.get(normalize(s)) ?? normalize(s);
function classOf(id, classes, labels) {
  const declared = normalize(classes[id]);
  if (declared && !["unknown", "object", "prop", "entity", "item", "furniture"].includes(declared))
    return family(declared);
  // Generic registration: accept only a complete label in a delimited entity name.
  const words = " " + normalize(id) + " ";
  const term = labels.find((label) => words.includes(" " + label + " "));
  return term ? family(term) : null;
}
const minimumPixels = (n) => Math.max(12, Math.ceil(n * 0.00008));

// Components follow the reference mask (before confidence filtering, to avoid fragmenting
// thin objects). Only reliable depth samples contribute to their location and stored runs.
function buildFrame(ref, size, planes) {
  const { width: w, height: h } = size,
    n = w * h,
    seen = new Uint8Array(n),
    queue = new Int32Array(n);
  const { pixelToWorld } = pixelMapping(ref.calibration),
    regions = [];
  for (let start = 0; start < n; start++) {
    if (seen[start]) continue;
    let head = 0,
      end = 1;
    const label = ref.semantic[start],
      valid = [];
    seen[start] = 1;
    queue[0] = start;
    while (head < end) {
      const i = queue[head++],
        x = i % w;
      if (ref.valid[i]) valid.push(i);
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j >= 0 && j < n && !seen[j] && ref.semantic[j] === label) {
          seen[j] = 1;
          queue[end++] = j;
        }
      }
    }
    if (valid.length < minimumPixels(n) || !ref.labels[label]) continue;
    valid.sort((a, b) => a - b);
    const runs = [],
      axes = [[], [], []],
      stride = Math.max(1, Math.floor(valid.length / 256));
    let x0 = w,
      y0 = h,
      x1 = 0,
      y1 = 0;
    for (let k = 0; k < valid.length; k++) {
      const i = valid[k],
        x = i % w,
        y = Math.floor(i / w);
      if (k === 0 || i !== valid[k - 1] + 1) runs.push(i, 1);
      else runs[runs.length - 1]++;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
      if (k % stride === 0) pixelToWorld(x, y, ref.depth[i]).forEach((v, a) => axes[a].push(v));
    }
    for (const axis of axes) axis.sort((a, b) => a - b);
    const quantile = (q) => axes.map((axis) => axis[Math.floor(q * (axis.length - 1))]);
    const center = quantile(0.5),
      low = quantile(0.05),
      high = quantile(0.95);
    regions.push({
      label: ref.labels[label],
      center,
      low,
      high,
      box: [x0, y0, x1, y1],
      runs,
      support: supports(planes, center, low, high)[0]?.id,
    });
  }
  return regions;
}

async function evidence(ref, size, planes, cache) {
  const hash = createHash("sha256")
    .update("semantic-regions-v1")
    .update(ref.valid)
    .update(Buffer.from(ref.depth.buffer, ref.depth.byteOffset, ref.depth.byteLength))
    .update(Buffer.from(ref.semantic.buffer, ref.semantic.byteOffset, ref.semantic.byteLength))
    .update(JSON.stringify([size, ref.calibration, ref.labels, planes]))
    .digest("hex");
  const path = join(cache, hash + ".json");
  try {
    return { hash, regions: JSON.parse(await readFile(path, "utf8")) };
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const regions = buildFrame(ref, size, planes);
  await mkdir(cache, { recursive: true });
  const tmp = path + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(regions));
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
  return { hash, regions };
}

export function semanticCoverage(size, planes, cache, roi) {
  const groups = [],
    signatures = [];
  return {
    async frame(ref, capture, ids, depthMatches) {
      const diagnostic = Buffer.alloc(size.width * size.height * 3);
      const dictionary = capture.semanticClasses;
      if (!dictionary) throw Error("Semantic coverage requires a calibrated capture with semanticClasses");
      const { hash, regions } = await evidence(ref, size, planes, cache);
      signatures.push([ref.frame, hash]);
      const labels = [...new Set([...Object.values(ref.labels).map(normalize), ...alias.keys()])].sort(
        (a, b) => b.length - a.length,
      );
      const classes = capture.semanticGroups.map((id) => classOf(id, dictionary, labels));
      for (const region of regions) {
        const { label, box, center, low, high, support, runs } = region;
        const observed = family(label),
          occupants = new Map();
        let valid = 0,
          matched = 0,
          unknown = 0,
          compatible = 0,
          exposed = 0;
        for (let k = 0; k < runs.length; k += 2)
          for (let i = runs[k]; i < runs[k] + runs[k + 1]; i++) {
            if (
              roi &&
              (i % size.width < roi[0] ||
                i % size.width >= roi[2] ||
                Math.floor(i / size.width) < roi[1] ||
                Math.floor(i / size.width) >= roi[3])
            )
              continue;
            const index = ids[2 * i] * 256 + ids[2 * i + 1],
              id = capture.semanticGroups[index - 2] ?? (index ? "(unregistered)" : "(empty)");
            valid++;
            occupants.set(id, (occupants.get(id) ?? 0) + 1);
            if (index && !classes[index - 2]) unknown++;
            if (
              !index ||
              (classes[index - 2] !== observed &&
                ["desk", "floor", "wall", "shelf", "cabinet", "ceiling", "ground"].includes(
                  classes[index - 2],
                ))
            )
              exposed++;
            const sameClass = classes[index - 2] === observed;
            if (sameClass) {
              compatible++;
              if (depthMatches[i]) matched++;
            }
            const color = sameClass
              ? depthMatches[i]
                ? [53, 148, 112]
                : [66, 142, 228]
              : index && !classes[index - 2]
                ? [165, 115, 190]
                : [238, 144, 60];
            diagnostic.set(color, i * 3);
          }
        if (valid < minimumPixels(size.width * size.height)) continue;
        const sample = {
          frame: ref.frame,
          box,
          valid,
          matched,
          compatible,
          unknown,
          exposed,
          occupyingEntity: [...occupants].sort((a, b) => b[1] - a[1])[0][0],
        };
        // Associate overlapping same-class measurements by robust world extent.
        // Permit at most one component per view in a group; these are evidence regions.
        let best,
          nearest = Infinity;
        for (const g of groups) {
          if (g.label !== label || g.views.at(-1).frame === ref.frame) continue;
          const scale = Math.max(1e-8, Math.min(Math.hypot(...high.map((x, i) => x - low[i])), g.span));
          const distance = Math.hypot(...center.map((x, i) => x - g.center[i])) / scale;
          if (distance < 0.55 && distance < nearest) {
            nearest = distance;
            best = g;
          }
        }
        if (!best) {
          best = { label, center, support, span: Math.hypot(...high.map((x, i) => x - low[i])), views: [] };
          groups.push(best);
        }
        best.views.push(sample);
      }
      return diagnostic;
    },
    finish() {
      const regions = groups.map(({ span, ...g }) => {
        const mean = (k) => g.views.reduce((v, s) => v + s[k] / s.valid, 0) / g.views.length;
        const failing = g.views.filter(v => v.matched < .5 * v.valid);
        const candidates = mean("matched") < .5 && failing.length ? failing : g.views;
        const bestView = candidates.reduce((a,b) => a.valid >= b.valid ? a : b);
        const coverage = mean("matched"),
          classCoverage = mean("compatible");
        const diagnosis =
          coverage >= 0.5
            ? "covered"
            : mean("unknown") >= 0.5
              ? "unclassified-render"
              : classCoverage >= 0.5
                ? "depth-disagreement"
                : mean("exposed") >= 0.5
                  ? "potential-omission"
                  : "class-disagreement";
        return {
          ...g,
          coverage,
          classCoverage,
          unknownFraction: mean("unknown"),
          diagnosis,
          bestView: { frame: bestView.frame, box: bestView.box, occupyingEntity: bestView.occupyingEntity },
        };
      });
      return {
        version: 1,
        signature: createHash("sha256").update(JSON.stringify(signatures)).digest("hex"),
        coverage: regions.length ? regions.reduce((s, r) => s + r.coverage, 0) / regions.length : null,
        regions,
      };
    },
  };
}
