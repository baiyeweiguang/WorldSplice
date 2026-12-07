import { mkdir, mkdtempDisposable } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readObservation } from "./observation.mjs";
import { compare } from "./compare.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    alignment: { type: "string" },
    navigation: { type: "boolean" },
    capture: { type: "string" },
    world: { type: "string" },
    module: { type: "string", multiple: true },
    views: { type: "string" },
    tolerance: { type: "string" },
    entity: { type: "string" },
    roi: { type: "string" },
  },
});
if (
  positionals.length !== 2 ||
  Boolean(values.capture) === Boolean(values.world) ||
  ((values.module || values.navigation) && !values.world)
)
  throw Error(
    "node score.mjs <bundle> <fresh-out> (--world <workspace> [--module game/client.ts] | --capture <dir>) [--views 0,5] [--tolerance 0.05] [--entity id] [--roi x0,y0,x1,y1]",
  );
const [bundle, out] = positionals,
  obs = await readObservation(bundle, values.alignment);
const selected = values.views?.split(",").map(Number);
if (
  selected &&
  (new Set(selected).size !== selected.length || selected.some((i) => !Number.isInteger(i) || !obs.views[i]))
)
  throw Error("Invalid views");
await mkdir(dirname(out), { recursive: true });
await using tmp = await mkdtempDisposable(join(dirname(out), ".score-"));
const dir = values.capture ?? join(tmp.path, "capture");
if (values.world) {
  const { captureViews } = await import("../../../../WorldEngine/src/cli/capture-views.ts");
  await captureViews(
    resolve(values.world),
    {
      navigation: values.navigation,
      size: obs.size,
      views: selected ? selected.map((i) => obs.views[i]) : obs.views,
    },
    dir,
    values.module,
  );
}
const { feedback, semanticCoverage, revision, entry, navigation } = await compare(obs, dir, out, {
  feedback: true,
  roi: values.roi?.split(",").map(Number),
  selected,
  tolerance: Number(values.tolerance ?? 0.05),
});
const priorities = Object.entries(feedback.entities)
  .filter(([, m]) => m.tooNear + m.tooFar > 0)
  .sort(([, a], [, b]) => b.tooNear + b.tooFar - a.tooNear - a.tooFar)
  .slice(0, 5)
  .map(([id, m]) => ({ id, matchFraction: m.matchFraction, ...m.diagnostic }));
console.log(
  JSON.stringify({
    report: join(out, "report.json"),
    revision,
    navigation,
    entry,
    global: feedback.global,
    unassigned: feedback.unassigned,
    priorities,
    semanticCoverage: semanticCoverage?.coverage ?? null,
    semanticGaps: semanticCoverage?.regions.filter(r => r.coverage < .5)
      .sort((a,b) => Number(b.diagnosis === "potential-omission")-Number(a.diagnosis === "potential-omission") || b.views.length-a.views.length || a.coverage-b.coverage).slice(0,8)
      .map(({label,center,support,bestView,coverage,classCoverage,unknownFraction,diagnosis,views}) =>
        ({label,center,support,bestView,coverage,classCoverage,unknownFraction,diagnosis,views:views.length})),
    target: values.entity
      ? {
          id: values.entity,
          score: Object.hasOwn(feedback.entities, values.entity) ? feedback.entities[values.entity] : null,
        }
      : undefined,
  }),
);
