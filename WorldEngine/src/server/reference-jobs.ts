import { resources } from "./paths.ts";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { IncomingMessage } from "node:http";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { worldRecords } from "../world-library.ts";

type Progress = { phase: string; completed?: number; totalFiles?: number; observationId?: string };
type Result = { id: string; dir: string; cached: boolean; serverCached: boolean; kind: string };
type Prepare = (args: {
  media: string;
  cache: string;
  endpoint?: string;
  frames: number;
  resolution: number;
  signal: AbortSignal;
  onProgress: (event: Progress) => void;
}) => Promise<Result>;
type Tool = { prepare: Prepare; mediaTypes: Record<string, string>; MAX_MEDIA_BYTES: number };
type Status = Progress & { job: string; error?: string; result?: Result };
type Job = { status: Status; control: AbortController; work?: Promise<void> };

export function referenceJobs(project: string) {
  const jobs = new Map<string, Job>();
  const key = (ws: string, id: string) => join(ws, id);
  function cancel(job: Job) {
    if (!["complete", "failed", "cancelled"].includes(job.status.phase)) {
      job.control.abort();
      job.status.phase = "cancelled";
    }
  }
  async function start(
    workspace: string,
    id: string,
    stream: IncomingMessage,
    frames: number,
    resolution: number,
  ) {
    const address = key(workspace, id);
    if (jobs.has(address)) throw Error("Job identifier already used");
    const job: Job = { status: { job: id, phase: "uploading" }, control: new AbortController() };
    jobs.set(address, job);
    // Keep a bounded history of finished requests. Active jobs retain their owning workspace.
    if (jobs.size > 128)
      for (const [k, j] of jobs) {
        if (!j.work && k !== address) jobs.delete(k);
        if (jobs.size <= 128) break;
      }
    let received!: () => void;
    const upload = new Promise<void>((r) => {
      received = r;
    });
    job.work = processMedia()
      .catch((e) => {
        job.status.error = String(e);
      })
      .finally(() => {
        job.work = undefined;
        received();
      });
    await upload;
    return job.status;
    async function processMedia() {
      let tmp: string | undefined;
      try {
        const tool: Tool = await import(
          /* @vite-ignore */ pathToFileURL(
            join(resources(project), "WorldAgent/skills/reference-to-world/scripts/prepare.mjs"),
          ).href
        );
        const ext = Object.keys(tool.mediaTypes).find(
          (e) => tool.mediaTypes[e] === stream.headers["content-type"]?.split(";")[0],
        );
        if (!ext) throw Error("Unsupported attachment type");
        const records = worldRecords(project, workspace);
        await mkdir(records, { recursive: true });
        tmp = await mkdtemp(join(records, "media-"));
        const media = join(tmp, "input" + ext);
        let bytes = 0;
        await pipeline(
          stream,
          new Transform({
            transform(chunk, _enc, cb) {
              bytes += chunk.length;
              cb(bytes > tool.MAX_MEDIA_BYTES ? Error("Attachment too large") : null, chunk);
            },
          }),
          createWriteStream(media, { flags: "wx" }),
          { signal: job.control.signal },
        );
        if (!bytes) throw Error("Empty attachment");
        const output = join(workspace, "output"),
          cache = join(output, "observations");
        if (!(await lstat(output)).isDirectory()) throw Error("Invalid world output directory");
        await mkdir(cache, { recursive: true });
        if (
          !(await lstat(cache)).isDirectory() ||
          (await realpath(cache)) !== join(await realpath(workspace), "output", "observations")
        )
          throw Error("Invalid observation directory");
        received();
        const result = await tool.prepare({
          media,
          cache,
          frames,
          resolution,
          endpoint: process.env.WORLDSPLICE_OBSERVATIONS_MCP,
          signal: job.control.signal,
          onProgress: (e) => {
            job.control.signal.throwIfAborted();
            Object.assign(job.status, e);
          },
        });
        job.control.signal.throwIfAborted();
        Object.assign(job.status, { phase: "complete", result });
      } catch (error) {
        Object.assign(job.status, {
          phase: job.control.signal.aborted ? "cancelled" : "failed",
          error: String(error),
        });
      } finally {
        if (tmp) await rm(tmp, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
  return {
    start,
    get: (ws: string, id: string) => jobs.get(key(ws, id))?.status,
    cancel(ws: string, id: string) {
      const job = jobs.get(key(ws, id));
      if (job) cancel(job);
      return job?.status;
    },
    forget(ws: string) {
      for (const [address, job] of jobs) {
        if (address === key(ws, job.status.job) && !job.work) jobs.delete(address);
      }
    },
    busy:()=>[...jobs.values()].some(j=>Boolean(j.work)),
    active(ws: string) {
      return [...jobs].some(([k, j]) => k === key(ws, j.status.job) && Boolean(j.work));
    },
    async close() {
      for (const j of jobs.values()) cancel(j);
      await Promise.allSettled([...jobs.values()].map((j) => j.work));
    },
  };
}
