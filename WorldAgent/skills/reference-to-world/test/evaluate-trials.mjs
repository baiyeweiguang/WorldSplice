// Host-only acceptance. Run after selection and publication by the agent.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { mkdir, mkdtempDisposable, writeFile, readFile } from "node:fs/promises";
import { selectTrial, changes } from "../scripts/select-trial.mjs";
import { readJson, readObservation } from "../scripts/observation.mjs";
import { compare } from "../scripts/compare.mjs";
import { captureViews } from "../../../../WorldEngine/src/cli/capture-views.ts";
import { readWorldInput, worldInput } from "../../../../WorldEngine/src/cli/world-input.ts";

const {
  positionals: [bundle, workspace, out, ...names],
  values,
} = parseArgs({ allowPositionals: true, options: { ready: { type: "string" } } });
if (!out || names.length < 2)
  throw Error("node test/evaluate-trials.mjs <full bundle> <workspace> <fresh-out> <trial-1> <trial-2> ...");
const world = resolve(workspace),
  root = join(world, "output");
const subset = await readJson(join(root, "authoring"), "manifest.json");
const trials = await Promise.all(
  names.map(async (dir) => ({ dir, report: await readJson(join(root, dir), "report.json") })),
);
const chosen = selectTrial(trials);
const head = await readWorldInput(await worldInput(world));
let published = chosen.best;
if (values.ready) {
  const before = trials.find((t) => t.dir === chosen.best).report;
  const after = await readJson(join(root, values.ready), "report.json");
  assert.equal(before.observationId, after.observationId);
  assert.deepEqual(before.feedback, after.feedback);
  assert.deepEqual(before.frames, after.frames);
  for (const { frame } of before.frames)
    for (const channel of ["current", "currentDepth", "error"]) {
      const file = frame + "-" + channel + ".png";
      assert.ok(
        (await readFile(join(root, chosen.best, file))).equals(
          await readFile(join(root, values.ready, file)),
        ),
        file,
      );
    }
  published = values.ready;
  trials.push({ dir: published, report: after });
}
assert.equal(
  head.release.entry,
  trials.find((t) => t.dir === published).report.entry,
  "Published entry differs from selection",
);
assert.equal(subset.observation_id, chosen.observationId);
for (const { report } of trials) {
  assert.equal(report.worldId, head.worldId);
  assert.deepEqual(
    report.frames.map((f) => f.frame).sort((a, b) => a - b),
    subset.sourceFrames.map((_, i) => i),
  );
  assert.equal(report.roi, undefined);
}
const selected = await readJson(join(root, published), "snapshot.json");
assert.deepEqual(selected.release, head.release);
assert.deepEqual(selected.resources, head.resources);
const obs = await readObservation(bundle);
assert.equal(subset.sourceObservation, obs.id);
const views = obs.views.filter((v) => !subset.sourceFrames.includes(v.frame));
assert.ok(views.length > 0);
await mkdir(out);
const reports = [];
for (const [name, dir] of [
  ["initial", names[0]],
  ["selected", published],
]) {
  const snapshot = join(root, dir, "snapshot.json");
  await using tmp = await mkdtempDisposable(join(out, ".capture-"));
  const capture = join(tmp.path, "capture");
  const index = await captureViews(
    name === "selected" ? world : snapshot,
    { size: obs.size, views, navigation: name === "selected" },
    capture,
  );
  assert.equal(index.entry, trials.find((t) => t.dir === dir).report.entry);
  reports.push(
    await compare(obs, capture, join(out, name), { feedback: true, tolerance: trials[0].report.tolerance }),
  );
}
const [initial, selectedReport] = reports;
const frames = initial.frames.map((f, i) => {
  const after = selectedReport.frames[i];
  assert.equal(after.valid, f.valid);
  return { frame: f.frame, valid: f.valid, before: f.coverage, after: after.coverage };
});
const navigation = selectedReport.navigation;
const summary = {
  world: head.worldId,
  revision: head.revision,
  published,
  observation: obs.id,
  authoringFrames: subset.sourceFrames,
  authoring: chosen,
  heldOut: {
    tolerance: initial.tolerance,
    initial: initial.feedback.global,
    selected: selectedReport.feedback.global,
    frames,
    entities: changes(initial, selectedReport),
  },
  navigation,
};
await writeFile(join(out, "summary.json"), JSON.stringify(summary, null, 2));
console.log(
  JSON.stringify({ initial: initial.feedback.global, selected: selectedReport.feedback.global, navigation }),
);
assert.ok(navigation.displacement > 1e-4 && navigation.directionChange > 1e-4, "Check hosted navigation");
