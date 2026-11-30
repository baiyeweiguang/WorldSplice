import { existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { readJson, writeJson } from "./files.ts";
import { worldSchema } from "../world/state.ts";
import { DatabaseSync } from "node:sqlite";

// The OS releases a SQLite write transaction when its owner exits, including after a crash.
export function acquireFileLock(path: string): () => void {
  const db = new DatabaseSync(path + ".lock.sqlite");
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    throw error;
  }
  return () => db.close();
}

export function isLockBusy(error: unknown): boolean {
  return (error as {errcode?:number} | undefined)?.errcode === 5;
}

/** Recover a pending snapshot written by a legacy publisher. */
export async function acquireWorldLock(path: string): Promise<() => void> {
  const release = acquireFileLock(path);
  try {
    const pending = path + ".pending";
    if (existsSync(pending)) {
      const snapshot = worldSchema.parse(await readJson(pending));
      await writeJson(path, snapshot);
      await unlink(pending);
    }
  }
  catch (error) { release(); throw error; }
  return release;
}
