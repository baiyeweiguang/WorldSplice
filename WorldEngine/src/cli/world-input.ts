import { access, lstat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { worldRecords } from "../world-library.ts";
import { freezeBytes, readModel } from "../world/assets.ts";
import { WorldPublisher } from "../world/publisher.ts";
import { legacyStateName, worldDataName } from "../world/revisions.ts";
import { worldSchema, type WorldState } from "../world/state.ts";
import { readJson, sha256, workspacePath } from "./files.ts";

const project = fileURLToPath(new URL("../../../", import.meta.url));
export type WorldInput = { kind: "workspace"; path: string } | { kind: "snapshot"; path: string };

/** A directory selects its head. The old canonical state.json remains a workspace selector. */
export async function worldInput(input: string): Promise<WorldInput> {
  const path = resolve(input);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info?.isDirectory()) return { kind: "workspace", path };
  if (basename(path).toLowerCase() === legacyStateName) return { kind: "workspace", path: dirname(path) };
  return { kind: !info && extname(path).toLowerCase() !== ".json" ? "workspace" : "snapshot", path };
}

export const workspaceRecords = (workspace: string) => worldRecords(project, workspace);
export const workspacePublisher = (workspace: string) => new WorldPublisher(workspace, join(workspaceRecords(workspace), "patches"));

export function readWorldInput(input: WorldInput) {
  return input.kind === "workspace" ? workspacePublisher(input.path).current() : readJson(input.path).then(worldSchema.parse);
}

/** Find the archive for a snapshot nested under its originating workspace. */
export async function worldAssetRoot(input: string): Promise<string> {
  const path = resolve(input);
  const directory = (await lstat(path).catch(() => undefined))?.isDirectory() ? path : dirname(path);
  for (let root = directory; ; root = dirname(root)) {
    if (await access(join(root, worldDataName)).then(() => true, () => false)) return root;
    if (dirname(root) === root) return directory;
  }
}

export async function importSnapshotRuntime(snapshot: string, workspace: string, state: WorldState) {
  if (state.release) {
    const code = state.modules?.find(module => module.plugin?.role === "client")?.plugin?.code;
    if (!code || sha256(Buffer.from(code)) !== state.release.entry) throw Error("Snapshot entry hash mismatch");
  }
  const versions = new Set([
    ...Object.values(state.release?.libraries ?? {}),
    ...Object.values(state.resources ?? {}),
    ...state.entities.flatMap(entity => entity.assetVersion ? [entity.assetVersion] : []),
  ]);
  if (!versions.size) return;
  const source = await worldAssetRoot(snapshot);
  for (const version of versions) {
    try { await readModel(workspace, "", version); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await freezeBytes(workspace, await readModel(source, "", version));
    }
  }
}

export function snapshotOutput(input: string) {
  const path = workspacePath(input);
  if (path.toLowerCase().split(sep).includes(worldDataName) || basename(path).toLowerCase() === legacyStateName) {
    throw Error("Choose a separate snapshot file outside the release archive");
  }
  return path;
}
