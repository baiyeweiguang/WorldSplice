import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, realpath } from "node:fs/promises";
import { extname, join } from "node:path";

export type MessageAttachment = { name: string; mime: string; file: string };
export async function deliverMessage(cwd: string, text: string, attachment?: MessageAttachment) {
  if (!attachment) return text;
  const root = await realpath(cwd);
  const parent = join(root, "attachments");
  await mkdir(parent, { recursive: true });
  if (await realpath(parent) !== parent) throw Error("Invalid attachment directory");
  const extension = extname(attachment.name).toLowerCase();
  const filename = randomUUID() + (/^\.[a-z0-9]{1,12}$/.test(extension) ? extension : "");
  await copyFile(attachment.file, join(parent, filename), constants.COPYFILE_EXCL);
  return text + "\n\n[Attachment] " + JSON.stringify({ name: attachment.name, type: attachment.mime, path: "attachments/" + filename });
}
