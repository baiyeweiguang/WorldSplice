import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  statSync,
  renameSync,
  watch,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { existingLibrary } from "../server/paths.ts";
import { worldsRoot } from "../world-library.ts";
import { isWorld, worldIdPattern } from "../server/workspace.ts";

export type Project = { data: string; path: string; pending: boolean };
export class InvalidWorld extends Error {}
function key(path: string) {
  const real = realpathSync.native(path);
  return process.platform === "win32" ? real.toLowerCase() : real;
}
function list(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x) => typeof x === "string" && isAbsolute(x)) : [];
}
export function projectStore(home: string, resources: string, legacy: string) {
  const file = join(home, "recent-worlds.json");
  mkdirSync(home, { recursive: true });
  if (!existsSync(file)) {
    try {
      writeFileSync(file, JSON.stringify({ version: 1, worlds: [] }, null, 2) + "\n", { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  function paths(): string[] {
    if (!existsSync(file)) return [];
    const data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (
      !Array.isArray(data?.worlds) ||
      list(data.worlds).length !== data.worlds.length ||
      (data.version !== undefined && data.version !== 1)
    )
      throw Error("Invalid recent-worlds.json");
    return data.worlds;
  }
  function validate(path: string) {
    const root = realpathSync.native(path);
    if (!isWorld(root)) throw new InvalidWorld("请选择具体的世界文件夹，例如 dark-souls。");
    if (!worldIdPattern.test(basename(root)))
      throw new InvalidWorld("世界目录名需符合世界 ID 格式，使用小写字母、数字、连字符或下划线。");
    return root;
  }
  function recent() {
    const seen = new Set<string>();
    return paths().flatMap((path) => {
      try {
        const root = validate(path),
          k = key(root);
        if (seen.has(k)) return [];
        seen.add(k);
        return [{ name: basename(root), root, id: createHash("sha256").update(k).digest("hex") }];
      } catch {
        return [];
      }
    });
  }
  function parent(folder: string) {
    const path = realpathSync.native(folder);
    if (!statSync(path).isDirectory() || isWorld(path))
      throw new InvalidWorld("请选择用于存放新世界的父目录。");
    return path;
  }
  // Prior releases stored chat records separately. Resolve only their data directory.
  function dataHome(path: string) {
    let data = existingLibrary(path);
    if (!data) {
      try {
        const old = JSON.parse(readFileSync(join(legacy, "library-home.json"), "utf8"));
        data = list([old.home, ...list(old.recent)]).find((d) => {
          try {
            return key(worldsRoot(d)) === key(path);
          } catch {
            return false;
          }
        });
      } catch {}
    }
    return data ?? home;
  }
  function folder(path: string): Project {
    const real = validate(path);
    return { data: dataHome(dirname(real)), path: real, pending: false };
  }
  function sample() {
    const old = join(legacy, "workspace/worlds/falling-ball");
    if (isWorld(old)) return folder(old);
    const path = join(home, "examples/falling-ball");
    if (!existsSync(path)) cpSync(join(resources, "sample"), path, { recursive: true, force: false });
    return folder(path);
  }
  return {
    recent,
    subscribe(notify: () => void, onError: (e: Error) => void) {
      let timer: NodeJS.Timeout | undefined;
      const watcher = watch(home, { persistent: false }, (_event, name) => {
        if (name && name.toLowerCase() !== basename(file)) return;
        clearTimeout(timer);
        timer = setTimeout(notify, 100);
      });
      watcher.on("error", onError);
      return () => {
        clearTimeout(timer);
        watcher.close();
      };
    },
    folder,
    target(directory: string, name: string): Project {
      const base = parent(directory);
      return { data: dataHome(base), path: join(base, name), pending: true };
    },
    parent,
    sample,
    remember(path: string) {
      const root = validate(path);
      const worlds = [
        root,
        ...paths().filter((p) => {
          try {
            return key(p) !== key(root);
          } catch {
            return true;
          }
        }),
      ].slice(0, 30);
      mkdirSync(home, { recursive: true });
      const tmp = file + "." + randomUUID() + ".tmp";
      writeFileSync(tmp, JSON.stringify({ version: 1, worlds }, null, 2) + "\n", { flag: "wx" });
      try {
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    },
  };
}
