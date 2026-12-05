import { dirname, join, resolve } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { worldsRoot } from "../world-library.ts";
export const resources = (fallback: string) => process.env.WORLDSPLICE_RESOURCES || fallback;
export function existingLibrary(root: string) {
  for (const home of new Set([dirname(resolve(root)), dirname(realpathSync(root))])) {
    if (!existsSync(join(home, "harness-data"))) continue;
    const configured = worldsRoot(home);
    if (existsSync(configured) && realpathSync(configured) === realpathSync(root)) return home;
  }
}
