import { mkdir, mkdtempDisposable, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { dimensionsSchema } from "../gbuffer.ts";
import { calibratedCameraSchema } from "../calibrated-camera.ts";
import { buildWorldModules } from "../world/module-build.ts";
import { worldInput, readWorldInput } from "./world-input.ts";
import { defaultCaptureBrowser, withWorldPage } from "./world-page.ts";

const viewsSchema = z
  .object({
    navigation: z.boolean().optional(),
    size: dimensionsSchema,
    views: z.array(z.object({ frame: z.int().nonnegative(), calibration: calibratedCameraSchema })).min(1),
  })
  .refine(({ views }) => new Set(views.map((v) => v.frame)).size === views.length, "Duplicate frame");

export async function captureViews(
  world: string,
  request: unknown,
  output: string,
  modules: string[] = [],
  browser: string = defaultCaptureBrowser,
) {
  const { size, views, navigation: checkNavigation } = viewsSchema.parse(request);
  const input = await worldInput(world);
  const base = await readWorldInput(input);
  if (modules.length && input.kind !== "workspace") throw Error("Draft compilation requires a workspace");
  const state = modules.length ? await buildWorldModules(input.path, base, modules) : base;
  await mkdir(dirname(output), { recursive: true });
  await using pending = await mkdtempDisposable(join(dirname(output), ".capture-"));
  const { frames, navigation } = await withWorldPage(state.worldId, input.path, browser, async (page) => {
    const tick = await page.evaluate(
      async ({ json, size }) => (await window.worldCapture!.initialize(JSON.parse(json), size)).tick,
      { json: JSON.stringify(state), size },
    );
    const frames = [];
    for (const { frame, calibration } of views) {
      const result = await page.evaluate(
        (camera) => window.worldCapture!.named(0, ["rgb", "depth", "semantic"], camera),
        calibration,
      );
      if (result.tick !== tick || !result.semanticGroups) throw Error("Inconsistent capture");
      for (const name of ["rgb", "depth", "semantic"] as const) {
        const data = Buffer.from(result.channels[name]!, "base64");
        if (data.length !== size.width * size.height * (name === "semantic" ? 2 : 3))
          throw Error("Truncated " + name);
        await writeFile(join(pending.path, frame + "." + name), data, { flag: "wx" });
      }
      frames.push({
        frame,
        calibration,
        projection: result.projection,
        semanticGroups: result.semanticGroups,
        semanticClasses: result.semanticClasses,
      });
    }
    const navigation = checkNavigation
      ? await page.evaluate(async (json) => {
          const path = "/world-session.ts";
          const { WorldSession }: typeof import("../browser/world-session.ts") = await import(path);
          const session = await WorldSession.load(document.body, JSON.parse(json), true);
          const pose = async () =>
            (await session.captureOffline({ width: 320, height: 240 }, false, ["rgb"])).camera;
          const start = await pose();
          session.input({ type: "key", code: "KeyW", pressed: true }, true);
          session.input({ type: "held", keys: ["KeyW"], buttons: [] }, true);
          await session.advance(20);
          const walked = await pose();
          session.input({ type: "clear" }, true);
          session.input({ type: "look", dx: 70, dy: 15 }, true);
          await session.advance(2);
          const turned = await pose();
          const dir = (c: typeof start) => c.target.map((v, i) => v - c.position[i]);
          const diff = (a: number[], b: number[]) => Math.hypot(...a.map((v, i) => v - b[i]));
          const displacement = diff(start.position, walked.position);
          const directionChange = diff(dir(walked), dir(turned));
          return { displacement, directionChange, passed: displacement > 1e-4 && directionChange > 1e-4 };
        }, JSON.stringify(state))
      : undefined;
    return { frames, navigation };
  });
  const index = {
    size,
    worldId: state.worldId,
    baseRevision: base.revision,
    revision: state.revision,
    candidate: !!modules.length,
    entry: state.release?.entry,
    tick: state.tick,
    frames,
    navigation,
  };
  await writeFile(join(pending.path, "snapshot.json"), JSON.stringify(state), { flag: "wx" });
  await writeFile(join(pending.path, "capture.json"), JSON.stringify(index, null, 2), { flag: "wx" });
  await rename(pending.path, output);
  return index;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      world: { type: "string" },
      cameras: { type: "string" },
      out: { type: "string" },
      module: { type: "string", multiple: true },
      browser: { type: "string" },
    },
  });
  if (!values.world || !values.cameras || !values.out) {
    throw Error(
      "Expected --world <workspace|snapshot> --cameras <file> --out <new-directory> [--module game/client.ts]",
    );
  }
  await captureViews(
    resolve(values.world),
    JSON.parse(await readFile(values.cameras, "utf8")),
    resolve(values.out),
    values.module,
    values.browser,
  );
}
