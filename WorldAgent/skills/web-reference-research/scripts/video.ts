import { dirname, join } from "node:path";
import { Type } from "typebox";
import { publicUrl, saveReference } from "./store.ts";

// Use the same domain, DNS and redirect policies as the installed Pi fetch extension.
export function saveVideoTool(extensionPath: () => string | undefined) {
  return {
    name: "save_web_video",
    label: "Save reference video",
    description:
      "Archive a public direct MP4, WebM or MOV (up to 128 MiB). For hosted video pages use fetch_content to inspect frames.",
    parameters: Type.Object({
      url: Type.String(),
      sourcePage: Type.String(),
      use: Type.String({ minLength: 1, maxLength: 1600 }),
    }),
    async execute(
      _id: string,
      params: { url: string; sourcePage: string; use: string },
      signal: AbortSignal | undefined,
      _update: unknown,
      ctx: { cwd: string },
    ) {
      const source = extensionPath();
      const dir = source && dirname(source);
      if (!dir) throw Error("Web access package unavailable for video download");
      const guard = await import(join(dir, "ssrf-protection.ts"));
      const net = await import(join(dir, "utils.ts"));
      const url = publicUrl(params.url),
        page = publicUrl(params.sourcePage);
      const stop = AbortSignal.timeout(90000);
      const response = await net.runWithProxy(undefined, () =>
        guard.fetchRemoteUrl(
          url,
          { signal: signal ? AbortSignal.any([stop, signal]) : stop, headers: { Accept: "video/*" } },
          {
            ...guard.loadSsrfConfig(),
            domainPolicy: guard.loadFetchContentDomainPolicy(),
            redirects: guard.loadFetchContentRedirectPolicy(),
            proxy: net.getActiveProxy() ?? undefined,
          },
        ),
      );
      const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      const max = 128 * 1024 * 1024;
      if (
        !response.ok ||
        !["video/mp4", "video/webm", "video/quicktime"].includes(mime) ||
        Number(response.headers.get("content-length")) > max
      ) {
        await response.body?.cancel();
        throw Error("Expected a direct video within 128 MiB");
      }
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > max) throw Error("Video exceeds 128 MiB");
        chunks.push(Buffer.from(chunk));
      }
      if (!size) throw Error("Empty video response");
      const result = saveReference(ctx.cwd, Buffer.concat(chunks), mime, {
        url,
        page,
        use: params.use,
        category: "video",
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
    },
  };
}
