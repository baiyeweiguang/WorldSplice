import { createHash } from "node:crypto";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { publicUrl, saveReference, type Category } from "./scripts/store.ts";
import { saveVideoTool } from "./scripts/video.ts";

type Candidate = { url: string; bytes: Buffer; mime: string; timestamp?: string };
export default function webReferenceResearch(pi: ExtensionAPI) {
  const candidates = new Map<string, Candidate>();
  let size = 0;
  function remember(c: Candidate) {
    const key = createHash("sha256")
      .update(c.url)
      .update(c.timestamp ?? "")
      .update(c.bytes)
      .digest("hex")
      .slice(0, 24);
    if (!candidates.has(key)) {
      candidates.set(key, c);
      size += c.bytes.length;
      for (const [id, old] of candidates) {
        if (size <= 48 * 1024 * 1024 && candidates.size <= 64) break;
        candidates.delete(id);
        size -= old.bytes.length;
      }
    }
    return key;
  }
  pi.on("session_start", () => {
    candidates.clear();
    size = 0;
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== "fetch_content" || event.isError || event.input.auth) return;
    const urls = [
      ...(event.input.url ? [event.input.url] : []),
      ...(Array.isArray(event.input.urls) ? event.input.urls : []),
    ];
    const details = event.details as { successful?: number; timestamp?: string };
    if (
      urls.length !== 1 ||
      typeof urls[0] !== "string" ||
      !/^https?:\/\//i.test(urls[0]) ||
      details?.successful !== 1
    )
      return;
    const url = publicUrl(urls[0]);
    const items: string[] = [];
    for (const [i, block] of event.content.entries()) {
      if (
        block.type !== "image" ||
        !/^image\/(jpeg|png|webp|gif)$/.test(block.mimeType) ||
        block.data.length > 32 * 1024 * 1024
      )
        continue;
      const next = event.content[i + 1];
      const frameLabel = next?.type === "text" ? /^Frame at (.+)$/.exec(next.text)?.[1] : undefined;
      const timestamp = frameLabel ?? details.timestamp;
      const key = remember({
        url,
        mime: block.mimeType,
        bytes: Buffer.from(block.data, "base64"),
        timestamp,
      });
      items.push(key + (timestamp ? " frame " + timestamp : " image"));
    }
    if (!items.length && !event.input.prompt && !["answer", "extract"].includes(String(event.input.mode))) {
      const text = event.content.find((b) => b.type === "text");
      if (text?.type === "text" && text.text.length > 0 && text.text.length < 500000) {
        items.push(remember({ url, mime: "text/markdown", bytes: Buffer.from(text.text) }) + " page excerpt");
      }
    }
    if (items.length)
      return {
        content: [
          ...event.content,
          { type: "text", text: "Web reference candidates (save only when relevant): " + items.join(", ") },
        ],
      };
  });
  pi.registerTool({
    name: "save_web_reference",
    label: "Save web reference",
    description:
      "Save a selected image, frame or page excerpt returned by fetch_content to the active world's reference manifest. Use the candidate handle in the tool result.",
    parameters: Type.Object({
      candidate: Type.String(),
      sourcePage: Type.String(),
      category: Type.Union(["photo", "map", "design", "frame", "page"].map((v) => Type.Literal(v))),
      use: Type.String({ minLength: 1, maxLength: 1600 }),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const c = candidates.get(params.candidate);
      if (!c) throw Error("Candidate expired. Fetch the individual source URL again.");
      const category = params.category as Category;
      if (
        (c.mime === "text/markdown") !== (category === "page") ||
        (category === "frame") !== Boolean(c.timestamp)
      )
        throw Error("Select the category matching the fetched content");
      const result = saveReference(ctx.cwd, c.bytes, c.mime, {
        url: c.url,
        page: publicUrl(params.sourcePage),
        category,
        use: params.use,
        timestamp: c.timestamp,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });
  pi.registerTool(
    saveVideoTool(() => pi.getAllTools().find((tool) => tool.name === "fetch_content")?.sourceInfo.path),
  );
}
