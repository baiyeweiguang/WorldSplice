import { lstatSync } from "node:fs";
import { join } from "node:path";
export { worldIdPattern } from "../world/folder-name.ts";
export function isWorld(folder: string) {
  const stat = (...parts: string[]) => lstatSync(join(folder, ...parts), { throwIfNoEntry: false });
  return !!(
    stat()?.isDirectory() &&
    ((stat(".worldsplice")?.isDirectory() &&
      ["revisions.json", "revisions.pending.json"].some((file) => stat(".worldsplice", file)?.isFile())) ||
      (stat("WORLD.md")?.isFile() && stat("state.json")?.isFile()))
  );
}
