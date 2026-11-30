import { join } from "node:path";
import { z } from "zod";
import { readJson } from "../cli/files.ts";

export const legacyStateName = "state.json";
export const worldDataName = ".worldsplice";
export const revisionsName = "revisions.json";
export const pendingRevisionName = "revisions.pending.json";
export const revisionFile = (workspace: string) => join(workspace, worldDataName, revisionsName);

const revision = z.int().nonnegative();
export const revisionsSchema = z.strictObject({
  head: revision,
  undo: z.array(revision),
  redo: z.array(revision),
}).refine(({ head, undo, redo }) => [...undo, ...redo].every((id) => id < head),
  "History must refer to earlier revisions");
export type Revisions = z.infer<typeof revisionsSchema>;

export async function readRevisions(workspace: string): Promise<Revisions | undefined> {
  try {
    return revisionsSchema.parse(await readJson(revisionFile(workspace)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
