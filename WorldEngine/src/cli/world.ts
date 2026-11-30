import { randomUUID } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { RuntimeBridge } from "../browser/server/runtime-bridge.ts";
import { expandAssetAdds, publishModel } from "../world/assets.ts";
import { buildWorldModules, modulePaths } from "../world/module-build.ts";
import { applyWorldPatch, verifyGeometry, worldSchema, type WorldState } from "../world/state.ts";
import { positiveInteger, readJson, required, runCli, workspacePath, writeJson } from "./files.ts";
import { scaffoldStarterWorkspace, seedGame } from "./seed-game.ts";
import { acquireWorldLock } from "./world-lock.ts";
import { importSnapshotRuntime, readWorldInput, snapshotOutput, workspacePublisher, workspaceRecords, worldInput } from "./world-input.ts";

const example = fileURLToPath(new URL("../../examples/world-seed.json", import.meta.url));
type Patch = { requestId?: string; baseRevision: number; operations?: unknown[]; modules?: string[]; action?: string };

async function readPatch(path: string): Promise<Patch> {
  return (path === "-" ? JSON.parse(await text(process.stdin)) : await readJson(path)) as Patch;
}

async function applySnapshot(workspace: string, before: WorldState, patch: Patch) {
  if (patch.modules) {
    if (patch.operations || patch.action) throw new Error("Choose one patch type");
    if (before.revision !== patch.baseRevision) throw new Error("Revision conflict: current " + before.revision);
    return buildWorldModules(workspace, before, modulePaths.parse(patch.modules));
  }
  if (Array.isArray(patch.operations)) patch = { ...patch, operations: await expandAssetAdds(workspace, patch.operations) };
  return applyWorldPatch(before, patch);
}

/** Write an individual snapshot under its own file lock. */
async function saveSnapshot(path: string, prepare: () => Promise<WorldState>): Promise<WorldState> {
  await mkdir(dirname(path), { recursive: true });
  const release = await acquireWorldLock(path);
  try {
    const world = await prepare();
    await verifyGeometry(world);
    for (const entity of world.entities) {
      if (entity.assetId && !entity.assetVersion) entity.assetVersion = await publishModel(dirname(path), entity.assetId);
    }
    await writeJson(path, world);
    return world;
  } finally { release(); }
}

async function onlinePatch(workspace: string, patch: Patch) {
  const connection = await readJson(join(workspaceRecords(workspace), "connection.json")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  }) as { WORLDSPLICE_URL: string; WORLDSPLICE_TOKEN: string } | undefined;
  if (!connection) return;
  const call = (action: string, input: unknown) => fetch(connection.WORLDSPLICE_URL + "/" + action, {
    method: "POST", headers: { Authorization: "Bearer " + connection.WORLDSPLICE_TOKEN },
    body: JSON.stringify(input), signal: AbortSignal.timeout(70_000),
  });
  const status = await call("status", {}).catch((error: Error & { cause?: {code?: string} }) => {
    if (error.cause?.code !== "ECONNREFUSED") throw error;
  });
  if (!status?.ok || !(await status.json()).online) return;
  const response = await call("patch", patch);
  const receipt = await response.json();
  if (!response.ok || receipt.status !== "committed") throw new Error(JSON.stringify(receipt));
  return receipt;
}

/** Run an offline checkpoint through the same browser session used for interactive play. */
async function stepWorld(world: WorldState, ticks: number, path: string): Promise<WorldState> {
  const { withWorldPage } = await import("./world-page.ts");
  const result = await withWorldPage(world.worldId, path, process.platform === "win32" ? "msedge" : "chromium", async page => {
    await page.evaluate(data => window.worldCapture!.initialize(JSON.parse(data), { width: 320, height: 180 }), JSON.stringify(world));
    return page.evaluate(n => window.worldCapture!.advance(n), ticks);
  });
  return worldSchema.parse(result);
}

runCli(async () => {
  const { positionals: [command], values } = parseArgs({
    allowPositionals: true,
    options: {
      world: { type: "string" },
      from: { type: "string" },
      template: { type: "string", default: "starter" },
      id: { type: "string" },
      patch: { type: "string" },
      out: { type: "string" },
      ticks: { type: "string", default: "60" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (!command || values.help) {
    console.log(`Usage: npm run world -- <command> --world <workspace|snapshot.json> [--json]
  init       [--from <snapshot.json>] [--id <world-id>] [--template starter|falling-ball]
  validate
  migrate    (workspace)
  apply      --patch <transaction.json|->
  step       [--ticks 60] [--out <snapshot.json>]`);
    return;
  }
  const target = await worldInput(required(values.world, "world"));
  const { path } = target;
  if (command !== "validate") workspacePath(path);
  const publisher = target.kind === "workspace" ? workspacePublisher(path) : undefined;
  if (command === "request") {
    if (!publisher) throw Error("Choose a world workspace");
    const { action, value } = JSON.parse(await text(process.stdin));
    const bridge = new RuntimeBridge(path, join(workspaceRecords(path), "patches"));
    if (action !== "patch" && action !== "query") throw Error("Unsupported offline request");
    console.log(JSON.stringify(action === "patch" ? await bridge.patch(value) : await bridge.query(value)));
    return;
  }

  let world: WorldState;
  let output: string | undefined;
  switch (command) {
    case "init": {
      const source = worldSchema.parse(await readJson(values.from ?? example));
      const name = basename(path);
      const defaultId = publisher && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) ? name : source.worldId;
      const seed = worldSchema.parse({ ...source, worldId: values.id ?? defaultId, revision: 0 });
      const { template } = values;
      if (template !== "starter" && template !== "falling-ball") throw Error("Unknown template");
      const patch = values.patch ? await readPatch(values.patch) : undefined;
      const workspace = publisher ? path : dirname(path);
      const prepare = async () => {
        if (values.from) await importSnapshotRuntime(values.from, workspace, seed);
        const initial = seed.release ? seed : await seedGame(workspace, seed, template);
        const prepared = patch ? await applySnapshot(workspace, initial, patch) : initial;
        if (publisher && !seed.release) await scaffoldStarterWorkspace(workspace, prepared.worldId);
        return prepared;
      };
      if (publisher) {
        world = await publisher.initialize(prepare);
      } else {
        world = await saveSnapshot(snapshotOutput(path), async () => {
          const exists = await access(path).then(() => true, (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return false;
          });
          if (exists) throw Error("World already exists: " + path);
          return prepare();
        });
      }
      break;
    }
    case "migrate": {
      if (!publisher) throw Error("Choose a world workspace");
      world = await publisher.migrate();
      break;
    }
    case "validate": {
      world = await readWorldInput(target);
      await verifyGeometry(world);
      break;
    }
    case "apply": {
      const patch = await readPatch(required(values.patch, "patch"));
      if (publisher) {
        const request = { ...patch, requestId: patch.requestId ?? randomUUID() };
        const online = await onlinePatch(path, request);
        if (online && !values.json) { console.log(JSON.stringify(online)); return; }
        if (online) world = await publisher.current();
        else {
          const { receipt, state } = await publisher.publish(request);
          if (receipt.status !== "committed" || !state) throw Error(JSON.stringify(receipt));
          world = state;
        }
      } else {
        world = await saveSnapshot(snapshotOutput(path), async () => applySnapshot(dirname(path), await readWorldInput(target), patch));
      }
      break;
    }
    case "step": {
      const ticks = positiveInteger(values.ticks, "--ticks");
      if (publisher) {
        const state = await publisher.current();
        output = snapshotOutput(values.out ?? join(path, "snapshots", `step-${state.tick + ticks}-${randomUUID().slice(0, 8)}.json`));
        // The published baseline remains pinned while the offline simulation advances its copy.
        world = await saveSnapshot(output, () => stepWorld(state, ticks, path));
      } else {
        output = snapshotOutput(values.out ?? path);
        world = await saveSnapshot(output, async () => stepWorld(await readWorldInput(target), ticks, path));
      }
      break;
    }
    default:
      throw new Error(`Unknown world command: ${command}`);
  }
  console.log(values.json
    ? JSON.stringify(world)
    : `${world.worldId} | revision ${world.revision} | tick ${world.tick} | ${world.entities.length} entities${output ? " | " + output : ""}`);
});
