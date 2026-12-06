import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const categories = ["photo", "map", "design", "frame", "video", "page"] as const;
export type Category = (typeof categories)[number];
const formats: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "text/markdown": "md",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};
export type Source = { url: string; page: string; category: Category; use: string; timestamp?: string };
type Entry = { id: string; file: string; mime: string; bytes: number; sources: Source[] };
type Manifest = { version: 1; references: Entry[] };
function checked(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    throw Error("Unexpected linked reference path");
  return path;
}
function root(workspace: string, create: boolean) {
  let dir = realpathSync(workspace);
  for (const part of ["output", "references", "web"]) {
    dir = checked(join(dir, part));
    if (create && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  return dir;
}
function manifest(dir: string): Manifest {
  const path = checked(join(dir, "manifest.json"));
  if (!existsSync(path)) return { version: 1, references: [] };
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (data.version !== 1 || !Array.isArray(data.references)) throw Error("Unsupported reference manifest");
  return data;
}
function storage(mime: string, category: Category, hash: string) {
  const ext = formats[mime];
  if (!ext) throw Error("Unsupported reference format");
  const kind =
    category === "frame"
      ? "frames"
      : mime.startsWith("image/")
        ? "images"
        : mime.startsWith("video/")
          ? "videos"
          : "pages";
  return kind + "/" + hash + "." + ext;
}
function atomicWrite(destination: string, data: Buffer | string) {
  const temp = destination + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, data, { flag: "wx" });
    renameSync(temp, destination);
  } finally {
    rmSync(temp, { force: true });
  }
}
export function publicUrl(value: string) {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
    throw Error("A public HTTP(S) source is required");
  return url.href;
}
export function saveReference(workspace: string, bytes: Buffer, mime: string, source: Source) {
  const dir = root(workspace, true);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const id = "ref-" + hash.slice(0, 20);
  const file = storage(mime, source.category, hash);

  const db = new DatabaseSync(checked(join(dir, ".manifest-lock.sqlite")));
  try {
    db.exec("PRAGMA busy_timeout=15000; BEGIN IMMEDIATE");
    const data = manifest(dir);
    const entry = data.references.find((e) => e.id === id) ?? {
      id,
      file,
      mime,
      bytes: bytes.length,
      sources: [],
    };
    // Reusing footage as a photograph must not create a second physical copy.
    const validFiles = mime.startsWith("image/")
      ? [storage(mime, "photo", hash), storage(mime, "frame", hash)]
      : [file];
    if (entry.mime !== mime || entry.bytes !== bytes.length || !validFiles.includes(entry.file))
      throw Error("Reference digest conflict");
    const [folder, name] = entry.file.split("/");
    const subdir = checked(join(dir, folder));
    mkdirSync(subdir, { recursive: true });
    const dest = checked(join(subdir, name));
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (!existing || existing.size !== bytes.length || !readFileSync(dest).equals(bytes)) {
      atomicWrite(dest, bytes);
    }
    if (
      !entry.sources.some(
        (s) =>
          s.url === source.url &&
          s.page === source.page &&
          s.use === source.use &&
          s.category === source.category &&
          s.timestamp === source.timestamp,
      )
    )
      entry.sources.push(source);
    if (!data.references.includes(entry)) data.references.push(entry);
    atomicWrite(checked(join(dir, "manifest.json")), JSON.stringify(data, null, 2) + "\n");
    return { id, path: "output/references/web/" + entry.file };
  } finally {
    db.close();
  }
}
export function referencePreview(workspace: string, id: string) {
  if (!/^ref-[a-f0-9]{20}$/.test(id)) return;
  const dir = root(workspace, false);
  const entry = manifest(dir).references.find((e) => e.id === id);
  if (!entry || !/^image\/(jpeg|png|webp|gif)$/.test(entry.mime)) return;
  const match = /^(images|frames)\/([a-f0-9]{64})\.(jpg|png|webp|gif)$/.exec(entry.file);
  if (!match || match[3] !== formats[entry.mime] || !match[2].startsWith(id.slice(4))) return;
  const p = checked(join(checked(join(dir, match[1])), match[2] + "." + match[3]));
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > 32 * 1024 * 1024 || st.size !== entry.bytes) return;
  const bytes = readFileSync(p);
  if (createHash("sha256").update(bytes).digest("hex") !== match[2]) return;
  return { mime: entry.mime, bytes };
}
