import { join } from "node:path";

// Quantiles use a sparse histogram of log(1 + absolute relative error).
function meter() {
  return {
    valid: 0,
    matched: 0,
    tooNear: 0,
    tooFar: 0,
    noSurface: 0,
    signed: 0,
    absolute: 0,
    color: 0,
    bins: new Map(),
  };
}
function add(m, error, status, hit, color) {
  m.valid++;
  m.color += color;
  if (!hit) {
    m.noSurface++;
    return;
  }
  if (status === "conflict") m.tooNear++;
  else if (status === "missing") m.tooFar++;
  else m.matched++;
  m.signed += error;
  m.absolute += Math.abs(error);
  const bin = Math.round(Math.log1p(Math.abs(error)) * 10000);
  m.bins.set(bin, (m.bins.get(bin) ?? 0) + 1);
}
function score(m) {
  const { valid, matched, tooNear, tooFar, noSurface } = m,
    hits = valid - noSurface;
  const bins = [...m.bins].sort(([a], [b]) => a - b);
  function quantile(q) {
    let n = 0;
    for (const [b, count] of bins) {
      n += count;
      if (n >= hits * q) return Math.expm1(b / 10000);
    }
    return null;
  }
  return {
    valid,
    matched,
    tooNear,
    tooFar,
    noSurface,
    matchFraction: valid ? matched / valid : null,
    meanSignedRelativeOnHit: hits ? m.signed / hits : null,
    meanAbsoluteRelativeOnHit: hits ? m.absolute / hits : null,
    medianAbsoluteRelativeOnHit: quantile(0.5),
    p90AbsoluteRelativeOnHit: quantile(0.9),
    rgbMeanAbsoluteByteError: valid ? m.color / (3 * valid) : null,
  };
}
function scope() {
  return { global: meter(), unassigned: meter(), entities: new Map() };
}
function summarize(s) {
  return {
    global: score(s.global),
    unassigned: score(s.unassigned),
    entities: Object.fromEntries([...s.entities].map(([id, m]) => [id, score(m)])),
  };
}
export function depthFeedback() {
  const aggregate = scope(),
    worst = new Map();
  return {
    start({ width: w, height: h }, groups, ref, rgb) {
      const frame = scope(),
        boxes = new Map(),
        owners = new Uint32Array(w * h),
        indices = new Map();
      for (const id of groups) {
        if (!id) continue;
        indices.set(id, indices.size + 1);
        frame.entities.set(id, meter());
        if (!aggregate.entities.has(id)) aggregate.entities.set(id, meter());
      }
      return {
        pixel(i, id, hit, error, status) {
          let color = 0;
          for (let k = i * 3; k < i * 3 + 3; k++) color += Math.abs(ref.rgb[k] - rgb[k]);
          for (const s of [aggregate, frame]) {
            add(s.global, error, status, hit, color);
            add(id ? s.entities.get(id) : s.unassigned, error, status, hit, color);
          }
          if (id) {
            const x = i % w,
              y = Math.floor(i / w);
            owners[i] = indices.get(id);
            if (!boxes.has(id)) boxes.set(id, [x, y, x + 1, y + 1]);
            const b = boxes.get(id);
            b[0] = Math.min(x, b[0]);
            b[1] = Math.min(y, b[1]);
            b[2] = Math.max(x + 1, b[2]);
            b[3] = Math.max(y + 1, b[3]);
          }
        },
        async finish(number, images, dir, write) {
          const stats = summarize(frame);
          async function triptych(name, [x0, y0, x1, y1], owner) {
            const width = x1 - x0,
              height = y1 - y0,
              data = Buffer.alloc(9 * width * height);
            const panels = [images.referenceDepth, images.currentDepth, images.error];
            for (let y = y0; y < y1; y++)
              for (let x = x0; x < x1; x++) {
                const i = y * w + x;
                if (owner !== undefined && owners[i] !== owner) continue;
                for (let k = 0; k < 3; k++)
                  panels[k].copy(data, 3 * ((y - y0) * width * 3 + k * width + x - x0), i * 3, i * 3 + 3);
              }
            await write(join(dir, name), { width: 3 * width, height }, data);
            return name;
          }
          stats.image = await triptych(number + "-depth-comparison.png", [0, 0, w, h]);
          for (const [id, box] of boxes) {
            const v = stats.entities[id],
              owner = indices.get(id);
            v.box = box;
            v.image = await triptych(number + "-entity-" + owner + ".png", box, owner);
            const errors = v.tooNear + v.tooFar,
              p = worst.get(id);
            if (!p || errors > p.errors || (errors === p.errors && v.valid > p.valid))
              worst.set(id, { frame: number, box, image: v.image, errors, valid: v.valid });
          }
          return stats;
        },
      };
    },
    finish() {
      const stats = summarize(aggregate);
      for (const [id, v] of Object.entries(stats.entities)) v.diagnostic = worst.get(id) ?? null;
      return {
        version: 1,
        attribution: "rendered visible entity on valid reference rays",
        panels: ["observed Z", "rendered Z", "agreement"],
        colors: { green: "match", red: "too near", blue: "too far or no surface", black: "excluded" },
        quantileLogStep: 0.0001,
        ...stats,
      };
    },
  };
}
