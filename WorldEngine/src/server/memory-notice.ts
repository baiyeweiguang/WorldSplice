import { watchFile, unwatchFile } from "node:fs";
import { readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import type { WebSocket } from "ws";
import type { MemoryNotice } from "../browser/protocol.ts";

// Follow the atomic metadata replacement, including first creation and updates
// from another Pi process. watchFile shares one stat watcher per workspace.
export function attachMemoryNotice(workspace: string, client: WebSocket) {
  const file = join(workspace, ".pi", "world-memory", "index.json");
  let previous: number | null | undefined;
  let generation = 0;
  async function refresh() {
    const current = ++generation;
    let updatedAt: number | null = null;
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return;
      const data = JSON.parse(await readFile(file, "utf8"));
      const time = data?.lastUpdatedAt;
      if (Number.isSafeInteger(time) && time > 0 && time <= 8.64e15) updatedAt = time;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    if (current !== generation || client.readyState !== client.OPEN || previous === updatedAt) return;
    previous = updatedAt;
    client.send(JSON.stringify({ updatedAt } satisfies MemoryNotice));
  }
  watchFile(file, { interval: 800, persistent: false }, refresh);
  client.once("close", () => {
    generation++;
    unwatchFile(file, refresh);
  });
  client.on("error", () => client.terminate());
  void refresh();
}
