import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { frameBytes, type Dimensions, type Sequence } from "../gbuffer.ts";

export async function readJson(file: string): Promise<unknown> {
  const data = await readFile(file, "utf8");
  try {
    return JSON.parse(data.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`Invalid JSON in ${file}`, { cause: error });
  }
}

/** 先写并刷新同目录临时文件，再替换目标，避免读到写了一半的 JSON。 */
export async function writeJson(file: string, data: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", flush: true });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function createOutputDirectory(path: string): Promise<string> {
  const directory = workspacePath(path);
  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory);
  return directory;
}

const engineDirectory = fileURLToPath(new URL("../../", import.meta.url));

/** 将 CLI 的写入目标转换为绝对路径，并拒绝写入 WorldEngine 目录。 */
export function workspacePath(input: string): string {
  const path = resolve(input);
  const fromEngine = relative(engineDirectory, path);
  if (fromEngine !== ".." && !fromEngine.startsWith(`..${sep}`) && !isAbsolute(fromEngine)) {
    throw new Error("Choose a path in the world workspace, outside WorldEngine.");
  }
  return path;
}

export async function createSequenceDirectory(path: string): Promise<string> {
  const directory = await createOutputDirectory(path);
  await mkdir(join(directory, "frames"));
  return directory;
}

/** 用分辨率和清单中的 SHA-256 校验一帧的长度与内容。 */
export async function readGBufferFrame(input: string, size: Dimensions, frame: Sequence["frames"][number]): Promise<Buffer<ArrayBuffer>> {
  const payload = await readFile(join(input, frame.file));
  if (payload.length !== frameBytes(size) || sha256(payload) !== frame.sha256) {
    throw new Error(`G-Buffer payload failed length or SHA-256 check: ${frame.file}`);
  }
  return payload;
}

export function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing --${name}`);
  return value;
}

export function positiveInteger(value: string, name: string): number {
  const integer = Number(value);
  if (!/^\d+$/.test(value) || integer < 1 || !Number.isSafeInteger(integer)) {
    throw new Error(`${name} must be a positive integer`);
  }
  return integer;
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function runCli(main: () => Promise<void>): void {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
