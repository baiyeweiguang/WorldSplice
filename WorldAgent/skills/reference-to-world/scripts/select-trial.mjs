import { readJson } from "./observation.mjs";

function validate(report) {
  const { frames, feedback, tolerance, entry } = report;
  if (
    !report.worldId ||
    !report.observationId ||
    !entry ||
    !frames?.length ||
    feedback?.version !== 1 ||
    !(tolerance > 0 && tolerance < 1)
  )
    throw Error("Incomplete trial");
  if (report.navigation && report.navigation.passed !== true) throw Error("Hosted navigation probe failed");
  const counts = ["valid", "matched", "tooNear", "tooFar", "noSurface"];
  function check(m) {
    if (
      !m ||
      counts.some((k) => !Number.isSafeInteger(m[k]) || m[k] < 0) ||
      m.valid !== m.matched + m.tooNear + m.tooFar + m.noSurface
    )
      throw Error("Inconsistent counts");
  }
  const ids = new Set();
  for (const f of frames) {
    if (ids.has(f.frame) || !Number.isInteger(f.frame) || f.frame < 0) throw Error("Invalid frame");
    ids.add(f.frame);
    check(f.feedback.global);
  }
  const { global, entities, unassigned } = feedback;
  const meters = [...Object.values(entities), unassigned];
  [global, ...meters].forEach(check);
  for (const k of counts) {
    if (
      meters.reduce((a, m) => a + m[k], 0) !== global[k] ||
      frames.reduce((a, f) => a + f.feedback.global[k], 0) !== global[k]
    )
      throw Error("Aggregate mismatch");
  }
  if (!global.valid || global.valid === unassigned.valid) throw Error("No scored registered entities");
  const views = frames.map((f) => [f.frame, f.feedback.global.valid]).sort(([a], [b]) => a - b);
  return JSON.stringify([
    report.worldId,
    report.observationId,
    report.scale,
    report.alignment,
    report.registration,
    report.tick,
    tolerance,
    report.roi,
    !!report.navigation,
    views,
    report.semanticCoverage?.signature ?? null,
  ]);
}
const fraction = (m) => (m?.valid ? m.matched / m.valid : null);
export function changes(first, last) {
  const before = first.feedback.entities,
    after = last.feedback.entities;
  const get = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);
  return Object.fromEntries(
    [...new Set([...Object.keys(before), ...Object.keys(after)])].map((id) => {
      const a = get(before, id),
        b = get(after, id);
      return [
        id,
        {
          before: fraction(a),
          after: fraction(b),
          visibleBefore: a?.valid ?? 0,
          visibleAfter: b?.valid ?? 0,
          matchedDelta: (b?.matched ?? 0) - (a?.matched ?? 0),
        },
      ];
    }),
  );
}
export function selectTrial(trials) {
  if (!trials.length) throw Error("No trials");
  let signature, best, initial;
  const scores = [];
  for (const { dir, report, error } of trials) {
    let key;
    try {
      if (error) throw Error(error);
      key = validate(report);
    } catch (e) {
      scores.push({ dir, rejected: e.message });
      continue;
    }
    if (signature && key !== signature) throw Error("Incomparable views or settings in " + dir);
    signature = key;
    initial ??= report;
    const m = report.feedback.global;
    const semantic = report.semanticCoverage?.coverage ?? null;
    if (semantic !== null && !(Number.isFinite(semantic) && semantic >= 0 && semantic <= 1))
      throw Error("Invalid semantic coverage");
    const score = semantic === null ? fraction(m) : (fraction(m) + semantic) / 2;
    scores.push({ dir, entry: report.entry, matchFraction: fraction(m), semanticCoverage: semantic, score, valid: m.valid, matched: m.matched });
    if (!best || score > best.score) best = { dir, report, score };
  }
  if (!best) throw Error("No valid trial: " + JSON.stringify(scores));
  return {
    best: best.dir,
    entry: best.report.entry,
    observationId: initial.observationId,
    scores,
    score: best.score,
    gain: fraction(best.report.feedback.global) - fraction(initial.feedback.global),
    entities: changes(initial, best.report),
  };
}
if (import.meta.main) {
  const trials = await Promise.all(
    process.argv.slice(2).map(async (dir) => {
      try {
        return { dir, report: await readJson(dir, "report.json") };
      } catch (e) {
        return { dir, error: e.message };
      }
    }),
  );
  console.log(JSON.stringify(selectTrial(trials)));
}
