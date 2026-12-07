import ffmpeg from "@ffmpeg-installer/ffmpeg";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const [video, parent = "output/reference-frames"] = process.argv.slice(2);
if (!video) throw Error("Usage: node frames.mjs <video> [output-parent]");
const options = { windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 };
// Probe with the same bundled decoder used for seeking. No ffprobe dependency.
const probe = await run(ffmpeg.path, ["-hide_banner", "-i", video], options).catch(error => error);
const match = /Duration: (\d+):(\d+):([\d.]+)/.exec(probe.stderr ?? "");
if (!match) throw Error("Cannot determine video duration: " + String(probe.stderr ?? probe.message).slice(-500));
const duration = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
if (!(duration > 0)) throw Error("Video has no frames");
await mkdir(parent, { recursive: true });
const dir = await mkdtemp(join(parent, "rgb-"));
const frames = [];
const count = Math.min(8, Math.max(1, Math.ceil(duration)));
for (let index = 0; index < count; index++) {
  const time = duration * index / count;
  const file = join(dir, "view-" + index + ".jpg");
  await run(ffmpeg.path, ["-nostdin", "-hide_banner", "-loglevel", "error", "-ss", String(time),
    "-i", video, "-map", "0:v:0", "-frames:v", "1", "-vf", "scale='min(960,iw)':-2", "-q:v", "3", file], options);
  if (!(await stat(file)).size) throw Error("Empty video frame at " + time);
  frames.push({ time, file: basename(file) });
}
const manifest = join(dir, "frames.json");
await writeFile(manifest, JSON.stringify({ video, duration, frames }, null, 2));
console.log(manifest);
