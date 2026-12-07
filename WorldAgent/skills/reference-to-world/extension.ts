import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Read the destination from the user's reply. Assistant examples and tool output
// can also contain URLs and must never authorize sending an attachment.
function endpointFromReply(ctx: ExtensionContext) {
  const message = ctx.sessionManager.getBranch()
    .map(entry => entry.type === "message" ? entry.message : undefined)
    .findLast(message => message?.role === "user");
  const content = message?.content ?? "";
  const text = typeof content === "string" ? content : content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
  const urls = text.split("\n\n[Attachment] ", 1)[0].match(/https?:\/\/[^\s<>"'`，。；！？（）()]+/gi);
  if (urls?.length !== 1) throw Error("Please reply in chat with one full HTTP(S) MCP address.");
  const target = new URL(urls[0]);
  if (target.username || target.password) throw Error("Use a service URL without embedded credentials.");
  return target.href;
}

export default function referenceObservations(pi: ExtensionAPI) {
  let endpoint = process.env.WORLDSPLICE_OBSERVATIONS_MCP ?? "http://127.0.0.1:8100/mcp";
  const name = "prepare_observations";
  pi.registerTool({
    name, label: "Prepare observations",
    description: "Generate calibrated observations for an original upload. Use configure only after the user has replied in chat with their MCP address; it retries the same attachment at that address.",
    parameters: Type.Object({ attachment: Type.String(), configure: Type.Optional(Type.Boolean()) }),
    async execute(_id, params, signal, _update, ctx) {
      if (!/^attachments\/[a-f0-9-]{36}\.(mp4|mov|mkv|avi|webm|png|jpe?g|webp)$/.test(params.attachment)) throw Error("Expected an original uploaded image or video");
      const root = await realpath(ctx.cwd);
      const media = join(root, params.attachment);
      if (await realpath(media) !== media || !(await lstat(media)).isFile()) throw Error("Invalid attachment");
      if (params.configure) endpoint = endpointFromReply(ctx);
      const cache = join(root, "output", "observations");
      if (await realpath(join(root, "output")) !== join(root, "output")) throw Error("Invalid output directory");
      await mkdir(cache, { recursive: true });
      if (await realpath(cache) !== cache) throw Error("Invalid observation cache");
      const { prepare } = await import(pathToFileURL(join(process.env.WORLDSPLICE_SKILLS!, "reference-to-world/scripts/prepare.mjs")).href);
      try {
        const result = await prepare({ media, cache, endpoint, signal });
        const bundle = "output/observations/" + result.id;
        return { content: [{ type: "text", text: bundle }], details: { bundle } };
      } catch (error) {
        signal?.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: "No usable observations: " + reason }], details: { reason } };
      }
    },
  });
}
