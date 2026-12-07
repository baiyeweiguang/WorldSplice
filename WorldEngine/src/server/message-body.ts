import Busboy from "@fastify/busboy";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

export type UploadedFile = { file: string; name: string; mime: string };
export async function messageBody(request: IncomingMessage, readJson: (r: IncomingMessage) => Promise<unknown>, signal: AbortSignal) {
  const type = request.headers["content-type"] ?? "";
  if (!type.startsWith("multipart/form-data;")) {
    return { data: await readJson(request), attachment: undefined, async [Symbol.asyncDispose]() {} };
  }
  const parser = new Busboy({ headers: { "content-type": type }, limits: {
    fields: 1, files: 1, fieldSize: 128 * 1024, fileSize: 2 * 1024 ** 3, headerPairs: 32,
  } });
  const dir = await mkdtemp(join(tmpdir(), "worldsplice-upload-"));
  const cleanup = () => rm(dir, { recursive: true, force: true, maxRetries: 3 });
  let payload: string | undefined;
  let attachment: UploadedFile | undefined;
  let invalid = false;
  let saving: Promise<void> | undefined;
  parser.on("fieldsLimit", () => { invalid = true; });
  parser.on("filesLimit", () => { invalid = true; });
  parser.on("field", (key, value, _, truncated) => {
    if (key !== "message" || truncated) invalid = true;
    payload = value;
  });
  parser.on("file", (key, stream, name, _, mime) => {
    if (key !== "attachment" || !name || name.length > 255) invalid = true;
    const file = join(dir, "upload");
    attachment = { name, mime, file };
    stream.on("limit", () => { invalid = true; });
    parser.once("error", error => stream.destroy(error instanceof Error ? error : Error(String(error))));
    saving = pipeline(stream, createWriteStream(file, { flags: "wx" }), { signal });
    saving.catch(error => parser.destroy(error));
  });
  try {
    await pipeline(request, parser, { signal });
    await saving;
    if (invalid || !payload || !attachment || !(await stat(attachment.file)).size) throw Error("附件或消息格式无效。");
    return { data: JSON.parse(payload) as unknown, attachment, [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await saving?.catch(() => {});
    await cleanup();
    throw error;
  }
}
