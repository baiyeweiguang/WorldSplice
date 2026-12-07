import test from "node:test";
import assert from "node:assert/strict";
import { selectTrial } from "../scripts/select-trial.mjs";
const meter = (matched, n) => ({ matched, valid: n, tooNear: n - matched, tooFar: 0, noSurface: 0 });
function trial(dir, n) {
  const global = meter(n, 10);
  return {
    dir,
    report: {
      observationId: "experiment",
      worldId: "office",
      entry: dir,
      tolerance: 0.05,
      frames: [{ frame: 0, feedback: { global } }],
      feedback: { version: 1, global, unassigned: meter(0, 0), entities: { desk: global } },
    },
  };
}
test("best survives failed, regressed and tied trials", () => {
  const choice = selectTrial([
    trial("initial", 6),
    trial("better", 9),
    trial("worse", 4),
    { dir: "failed", error: "no capture" },
    trial("tie", 9),
  ]);
  assert.equal(choice.best, "better");
  assert.equal(choice.entities.desk.matchedDelta, 3);
  assert.equal(choice.scores[3].rejected, "no capture");
});
test("a depth improvement cannot hide a larger loss of reference coverage", () => {
  const full = trial("complete", 8), omitted = trial("omission", 9);
  full.report.semanticCoverage = { version: 1, signature: "same", coverage: 1 };
  omitted.report.semanticCoverage = { version: 1, signature: "same", coverage: .5 };
  assert.equal(selectTrial([omitted, full]).best, "complete");
  omitted.report.semanticCoverage.signature = "different";
  assert.throws(() => selectTrial([omitted, full]), /Incomparable/);
});

test("different evaluation pixels or tolerances cannot compete", () => {
  for (const delta of [{ tolerance: 0.1 }, { roi: [1, 1, 4, 5] }, { observationId: "other" }]) {
    const second = trial("second", 9);
    Object.assign(second.report, delta);
    assert.throws(() => selectTrial([trial("first", 3), second]), /Incomparable/);
  }
  const blank = trial("blank", 5);
  const { feedback } = blank.report;
  feedback.unassigned = feedback.global;
  feedback.entities = {};
  assert.throws(() => selectTrial([blank]), /No scored registered entities/);
});
