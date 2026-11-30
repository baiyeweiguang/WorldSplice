import { isDeepStrictEqual } from "node:util";
import { link, mkdir, realpath, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { readJson, writeJson } from "../cli/files.ts";
import { legacyStateName, readRevisions, worldDataName } from "./revisions.ts";
import { worldSchema, type WorldState } from "./state.ts";

const releasePath = (workspace: string, revision: number) => join(workspace, worldDataName, "releases", `${revision}.json`);

export async function archiveRelease(workspace: string, state: WorldState) {
  const path = releasePath(workspace, state.revision);
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  if (await realpath(dir) !== join(await realpath(workspace), worldDataName, "releases")) {
    throw Error("Invalid release archive directory");
  }
  const temp = join(dir, randomUUID() + ".tmp");
  await writeJson(temp, state);
  try {
    await link(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!isDeepStrictEqual(await readArchivedRelease(workspace, state.revision), worldSchema.parse(state))) {
      throw Error("Published revision already exists");
    }
  } finally {
    await unlink(temp);
  }
}

export async function readArchivedRelease(workspace: string, revision: number) {
  const state = worldSchema.parse(await readJson(releasePath(workspace, revision)));
  if (state.revision !== revision) throw Error("Release revision does not match its archive path");
  return state;
}

export async function readRelease(workspace: string, revision: number) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw Error("Invalid revision");
  const index = await readRevisions(workspace);
  const legacy = index ? undefined : worldSchema.parse(await readJson(join(workspace, legacyStateName)));
  if (revision > (index?.head ?? legacy!.revision)) {
    throw Object.assign(Error("Revision has not been published"), { code: "ENOENT" });
  }
  try {
    return await readArchivedRelease(workspace, revision);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || legacy?.revision !== revision) throw error;
    return legacy;
  }
}
