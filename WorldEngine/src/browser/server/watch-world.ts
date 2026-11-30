import { lstatSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { legacyStateName, pendingRevisionName, revisionsName, worldDataName } from "../../world/revisions.ts";

/** Observe atomic head replacements as well as an old workspace's first migration. */
export function watchWorld(workspace: string, changed: () => void, onError: (error: Error) => void) {
  const metadata = join(workspace, worldDataName);
  let index: FSWatcher | undefined;
  function watchIndex() {
    if (index || !lstatSync(metadata, { throwIfNoEntry: false })?.isDirectory()) return;
    try {
      index = watch(metadata, { persistent: false }, (_event, name) => {
        if (name === null || name === revisionsName || name === pendingRevisionName) changed();
      });
      index.on("error", onError);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const root = watch(workspace, { persistent: false }, (_event, name) => {
    try {
      if (name === null || name === worldDataName) watchIndex();
      if (name === null || name === worldDataName || name === legacyStateName || name === legacyStateName + ".pending") changed();
    } catch (error) { onError(error as Error); }
  });
  root.on("error", onError);
  try { watchIndex(); }
  catch (error) { root.close(); throw error; }
  return () => { root.close(); index?.close(); };
}
