import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const libraryConfig = (project: string) => join(project, "harness-data", "world-library.json");

export function worldsRoot(project: string): string {
  const file = libraryConfig(project);
  if (!existsSync(file)) return join(project, "worlds");
  const value = JSON.parse(readFileSync(file, "utf8")).root;
  if (typeof value !== "string" || !isAbsolute(value)) throw new Error("Invalid worlds root in " + file);
  return resolve(value);
}

// Keep existing receipts and sessions at their original paths for the default library.
export function recordsRoot(project: string, root: string): string {
  const key = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
  if (key(root) === key(resolve(project, "worlds"))) return join(project, "harness-data/worlds");
  const hash = createHash("sha256").update(key(root)).digest("hex");
  return join(project, "harness-data/libraries", hash);
}

export function worldRecords(project: string, workspace: string): string {
  return join(recordsRoot(project, dirname(resolve(workspace))), basename(workspace));
}
