import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { framePath, sequenceSchema } from "../gbuffer.ts";
import { createSequenceDirectory, readGBufferFrame, readJson, required, runCli, sha256, writeJson } from "./files.ts";

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

runCli(async () => {
  const { values } = parseArgs({ options: {
    input: { type: "string" },
    out: { type: "string" },
    url: { type: "string", default: "http://127.0.0.1:8787" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: npm run render -- --input <G-Buffer directory> --out <directory> [--url http://127.0.0.1:8787]");
    return;
  }

  const input = resolve(required(values.input, "input"));
  const destination = required(values.out, "out");
  const { frames, format, ...metadata } = sequenceSchema.parse(await readJson(join(input, "manifest.json")));
  const { width, height } = metadata;
  const url = new URL("/v1/render-frame", values.url);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Renderer URL must use HTTP or HTTPS");
  url.search = new URLSearchParams({ width: String(width), height: String(height) }).toString();

  const directory = await createSequenceDirectory(destination);
  // 逐帧提交已校验的 G-Buffer，记录 PNG 哈希及对应的输入帧哈希。
  const rendered = [];
  for (const frame of frames) {
    const payload = await readGBufferFrame(input, metadata, frame);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-GBuffer-Format": format },
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok || response.headers.get("content-type") !== "image/png") {
      await response.body?.cancel();
      throw new Error(`Renderer returned HTTP ${response.status} or an invalid content type for frame ${frame.index}`);
    }
    const png = Buffer.from(await response.arrayBuffer());
    if (png.length < 33 || !png.subarray(0, 8).equals(pngSignature) || png.toString("ascii", 12, 16) !== "IHDR"
      || png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) {
      throw new Error(`Renderer returned an invalid PNG or dimensions for frame ${frame.index}`);
    }
    const file = framePath(frame.index, "png");
    await writeFile(join(directory, file), png, { flag: "wx" });
    rendered.push({ index: frame.index, tick: frame.tick, file, inputSha256: frame.sha256, sha256: sha256(png) });
  }

  await writeJson(join(directory, "manifest.json"), { ...metadata, format: "cwm-rgb-png-v1", sourceFormat: format, frames: rendered });
  console.log(`Rendered ${rendered.length} PNG frames in ${directory}`);
});
