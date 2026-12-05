import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, dirname, extname, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { McpClient, StreamableHttpTransport } from "../../../pi/packages/mcp/dist/index.js";
import { readObservation } from "./observation.mjs";

export const mediaTypes = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".webm": "video/webm",
};
export const MAX_MEDIA_BYTES = 2 * 1024 ** 3;
const hex = /^[a-f\d]{64}$/,
  required = [
    "geometry.npz",
    "semantic.npy",
    "labels.json",
    "static_cloud.ply",
    "semantic_cloud.npz",
    "cameras.json",
    "transforms.json",
    "structures.json",
    "report.json",
  ];
const json = async (res) => {
  if (!res.ok) throw Error("HTTP " + res.status + " " + res.statusText);
  return res.json();
};
const hashFile = async (path, signal) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest("hex");
};
function inventory(manifest) {
  const seen = new Set(),
    { files, count } = manifest.keyframes;
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > 128 ||
    files.length !== count ||
    files.some((f, i) => f.index !== i)
  )
    throw Error("Invalid frame inventory");
  const entries = [...manifest.artifacts, ...files, ...manifest.visualization].map((entry) => {
    const name = entry.path?.replace(/^\.\//, "");
    if (
      !/^(?:[a-zA-Z0-9_-]+\/)?[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(name) ||
      seen.has(name) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes <= 0 ||
      !hex.test(entry.sha256)
    )
      throw Error("Invalid artifact " + name);
    seen.add(name);
    return { ...entry, name };
  });
  if (required.some((name) => !seen.has(name)) || !manifest.visualization.length)
    throw Error("Incomplete observation package");
  return entries;
}
async function matches(dir, entries, manifest, signal) {
  try {
    if (!(await lstat(dir)).isDirectory()) return false;
    if ((await readFile(join(dir, "manifest.json"), "utf8")) !== JSON.stringify(manifest, null, 2))
      return false;
    for (const item of entries) {
      const p = join(dir, item.name),
        s = await lstat(p);
      if (!s.isFile() || s.size !== item.bytes || (await hashFile(p, signal)) !== item.sha256) return false;
    }
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}
export async function prepare({
  media,
  cache,
  endpoint = "http://127.0.0.1:8100/mcp",
  frames = 16,
  resolution = 504,
  signal: external,
  onProgress = () => {},
}) {
  const signal = external
    ? AbortSignal.any([external, AbortSignal.timeout(3600000)])
    : AbortSignal.timeout(3600000);
  const base = new URL(endpoint),
    type = mediaTypes[extname(media).toLowerCase()];
  if (
    !type ||
    !Number.isInteger(frames) ||
    frames < 1 ||
    frames > 128 ||
    !Number.isInteger(resolution) ||
    resolution < 224 ||
    resolution > 1024
  )
    throw Error("Unsupported media or inference parameters");
  const size = (await stat(media)).size;
  if (!size || size > MAX_MEDIA_BYTES) throw Error("Invalid media length");
  signal.throwIfAborted();
  const hash = createHash("sha256");
  let source;
  async function* uploadBody() {
    source = createReadStream(media, { signal });
    for await (const chunk of source) {
      hash.update(chunk);
      yield chunk;
    }
  }
  onProgress({ phase: "uploading" });
  let asset;
  try {
    asset = await json(
      await fetch(new URL("/uploads", base), {
        method: "POST",
        body: uploadBody(),
        duplex: "half",
        headers: { "content-type": type, "content-length": String(size) },
        redirect: "error",
        signal,
      }),
    );
  } finally {
    source?.destroy();
  }
  if (asset.sha256 !== hash.digest("hex") || asset.bytes !== size || !asset.pipeline_version)
    throw Error("Upload integrity check failed");
  const client = new McpClient({ name: "worldsplice-reference", version: "1", requestTimeoutMs: 3600000 });
  let connecting = true;
  const transport = new StreamableHttpTransport({
    url: base,
    openGetStream: false,
    fetch: (url, init) =>
      fetch(
        url,
        connecting
          ? { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }
          : init,
      ),
  });
  // Pi issues cancellation asynchronously. Finish sending before closing its HTTP session.
  let cancellation;
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const pending = send(message, options);
    if (message.method === "notifications/cancelled") cancellation = pending.catch(() => {});
    return pending;
  };
  onProgress({ phase: "inference", assetId: asset.asset_id });
  let result;
  try {
    await client.connect(transport);
    connecting = false;
    signal.throwIfAborted();
    const reply = await client.callTool(
      "generate_observations",
      { asset_id: asset.asset_id, keyframes: frames, process_res: resolution, reuse: true },
      { signal, timeoutMs: 3590000 },
    );
    result = reply.structuredContent ?? JSON.parse(reply.content.find((c) => c.type === "text").text);
    if (result.result) result = result.result;
    if (reply.isError || result.status !== "success")
      throw Error(result.error ?? "Observation inference failed");
  } finally {
    if (cancellation)
      await Promise.race([cancellation, new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
    await client.close();
  }
  signal.throwIfAborted();
  const id = result.observation_id;
  if (!/^[a-f0-9]{12}$/.test(id)) throw Error("Invalid observation ID");
  // Published services may advertise their server-side loopback port.
  const url = new URL("/artifacts/" + id + "/manifest.json", base);
  const manifest = await json(await fetch(url, { signal, redirect: "error" }));
  const kind = type.startsWith("image/") ? "image" : "video";
  if (
    manifest.observation_id !== id ||
    manifest.video.sha256 !== asset.sha256 ||
    manifest.pipeline_version !== asset.pipeline_version ||
    manifest.media_kind !== kind ||
    manifest.parameters.keyframes !== (kind === "image" ? 1 : frames) ||
    manifest.parameters.process_res !== resolution
  )
    throw Error("Observation provenance mismatch");
  const entries = inventory(manifest),
    dir = join(cache, id);
  onProgress({ phase: "download", observationId: id, totalFiles: entries.length });
  if (await matches(dir, entries, manifest, signal))
    return { dir, id, kind, cached: true, serverCached: result.cached };
  const staging = join(cache, ".download-" + randomUUID());
  await mkdir(cache, { recursive: true });
  await mkdir(staging);
  try {
    let completed = 0;
    for (const item of entries) {
      const path = join(staging, item.name),
        digest = createHash("sha256");
      let bytes = 0;
      await mkdir(dirname(path), { recursive: true });
      const response = await fetch(new URL(item.name, url), { signal, redirect: "error" });
      if (!response.ok || !response.body) throw Error("Missing " + item.name);
      await pipeline(
        Readable.fromWeb(response.body),
        new Transform({
          transform(chunk, _enc, cb) {
            bytes += chunk.length;
            if (bytes > item.bytes) return cb(Error("Oversize " + item.name));
            digest.update(chunk);
            cb(null, chunk);
          },
        }),
        createWriteStream(path, { flags: "wx" }),
        { signal },
      );
      if (bytes !== item.bytes || digest.digest("hex") !== item.sha256) throw Error("Corrupt " + item.name);
      onProgress({
        phase: "download",
        observationId: id,
        totalFiles: entries.length,
        completed: ++completed,
      });
    }
    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2));
    await readObservation(staging);
    signal.throwIfAborted();
    try {
      await rename(staging, dir);
    } catch (e) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(e.code)) throw e;
      if (!(await matches(dir, entries, manifest, signal))) {
        // Preserve a damaged previous package for diagnosis.
        await rename(dir, dir + ".damaged-" + randomUUID());
        await rename(staging, dir);
      }
    }
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
  return { dir, id, kind, cached: false, serverCached: result.cached };
}
if (import.meta.main) {
  const {
    values,
    positionals: [media, cache],
  } = parseArgs({
    allowPositionals: true,
    options: { mcp: { type: "string" }, frames: { type: "string" }, res: { type: "string" } },
  });
  if (!media || !cache)
    throw Error("Usage: node prepare.mjs <local-media> <cache-directory> [--mcp URL --frames N --res N]");
  const c = new AbortController();
  process.once("SIGINT", () => c.abort());
  console.log(
    JSON.stringify(
      await prepare({
        media: resolve(media),
        cache: resolve(cache),
        endpoint: values.mcp ?? process.env.WORLDSPLICE_OBSERVATIONS_MCP,
        frames: Number(values.frames ?? 16),
        resolution: Number(values.res ?? 504),
        signal: c.signal,
        onProgress: (s) => console.error(JSON.stringify(s)),
      }),
    ),
  );
}
