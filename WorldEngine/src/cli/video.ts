import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { rename, rm, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { depthPreviewShade, PLANES, sequenceSchema, type Dimensions, type Sequence } from "../gbuffer.ts";
import { createOutputDirectory, readGBufferFrame, readJson, required, runCli, writeJson } from "./files.ts";

const pixelFormat = "yuv420p";

/** 将同一批 G-Buffer 的五个平面送入 FFmpeg，编码成时间对齐的调试视频。 */
async function encodeVideos(ffmpeg: string, input: string, sequence: Sequence, size: Dimensions, temporaryFiles: string[]): Promise<void> {
  const { width, height, fps, frames } = sequence;
  const planeBytes = width * height * 3;
  const depthStart = PLANES.indexOf("depth") * planeBytes;

  // The five contiguous RGB planes are already one vertically stacked RGB raster.
  const pads = PLANES.map((_, index) => `[p${index}]`);
  const filter = [
    `[0:v]split=${PLANES.length}${pads.join("")}`,
    ...PLANES.map((plane, index) => (
      `${pads[index]}crop=${width}:${height}:0:${index * height}:exact=1,pad=${size.width}:${size.height}:0:0,format=rgb24,`
      + `scale=out_color_matrix=bt709:out_range=tv,format=${pixelFormat}[${plane}]`
    )),
  ].join(";");
  const outputs = PLANES.flatMap((plane, index) => [
    "-map", `[${plane}]`, "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", pixelFormat,
    "-colorspace", "bt709", "-color_range", "tv", "-fps_mode", "passthrough", "-movflags", "+faststart",
    "-f", "mp4", temporaryFiles[index],
  ]);
  const encoder = spawn(ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-n",
    "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", `${width}x${height * PLANES.length}`,
    "-framerate", String(fps), "-i", "pipe:0",
    "-filter_complex", filter, ...outputs,
  ], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });

  let stderr = "";
  encoder.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-8192);
  });
  const finished = once(encoder, "close").then(([code, signal]) => {
    if (code !== 0) throw new Error(`FFmpeg exited with ${signal ?? `code ${code}`}`);
  });

  async function* inputFrames() {
    for (const frame of frames) {
      const bytes = await readGBufferFrame(input, sequence, frame);
      for (let pixel = depthStart; pixel < depthStart + planeBytes; pixel += 3) {
        const shade = depthPreviewShade(bytes[pixel], bytes[pixel + 1], bytes[pixel + 2]);
        bytes[pixel] = bytes[pixel + 1] = bytes[pixel + 2] = shade;
      }
      yield bytes;
    }
  }

  const writeFrames = pipeline(inputFrames(), encoder.stdin);
  try {
    await Promise.all([writeFrames, finished]);
  } catch (error) {
    encoder.kill();
    await Promise.allSettled([writeFrames, finished]);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error([message, stderr.trim()].filter(Boolean).join("\n"), { cause: error });
  }
}

runCli(async () => {
  const { values } = parseArgs({ options: {
    input: { type: "string" },
    out: { type: "string" },
    ffmpeg: { type: "string", default: "ffmpeg" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: npm run video -- --input <G-Buffer directory> --out <new directory> [--ffmpeg <executable>]");
    return;
  }

  const input = resolve(required(values.input, "input"));
  const destination = required(values.out, "out");
  const sequence = sequenceSchema.parse(await readJson(join(input, "manifest.json")));
  const directory = await createOutputDirectory(destination);
  // yuv420p 要求偶数尺寸，奇数边只向右或向下填充。
  const size = { width: sequence.width + sequence.width % 2, height: sequence.height + sequence.height % 2 };
  const clips = PLANES.map((plane) => {
    const file = `${plane}.mp4`;
    return { plane, file, temporary: join(directory, `${file}.part`), output: join(directory, file) };
  });
  try {
    await encodeVideos(values.ffmpeg, input, sequence, size, clips.map(({ temporary }) => temporary));
    const videos = [];
    for (const { plane, file, temporary, output } of clips) {
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(temporary)) digest.update(chunk);
      await rename(temporary, output);
      videos.push({ plane, file, sha256: digest.digest("hex") });
    }

    const { format, frames, ...metadata } = sequence;
    await writeJson(join(directory, "manifest.json"), {
      ...metadata,
      format: "cwm-gbuffer-debug-mp4-v1",
      sourceFormat: format,
      encoding: { container: "mp4", codec: "h264", pixelFormat, ...size },
      videos,
      frames: frames.map(({ index, tick, sha256 }) => ({ index, tick, inputSha256: sha256 })),
    });
  } catch (error) {
    const paths = clips.flatMap(({ temporary, output }) => [temporary, output]);
    await Promise.allSettled(paths.map((path) => rm(path, { force: true })));
    await rmdir(directory).catch(() => {});
    throw error;
  }

  console.log(`Encoded ${PLANES.length} MP4 previews with ${sequence.frames.length} frames each (${size.width}x${size.height}, ${sequence.fps} FPS) in ${directory}`);
});
