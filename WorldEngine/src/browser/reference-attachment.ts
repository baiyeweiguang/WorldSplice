const formats: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  webm: "video/webm",
};
export type Attachment = { job: string; scope: "edit" | "rebuild"; label: string };
export function referenceAttachment(root: HTMLElement, edit: boolean, update: () => void) {
  root.className = "reference-attachment";
  root.innerHTML =
    '<input type="file" aria-label="选择参考图片或视频" hidden><button type="button" class="attach">＋ 参考图片或视频</button><div class="reference-card" hidden><span class="thumb"></span><span class="reference-name"></span><button type="button" class="remove">移除</button></div><select aria-label="修改范围" hidden><option value="edit">按描述增改</option><option value="rebuild">整体重建</option></select><span role="status"></span><button type="button" class="abort" hidden>取消处理</button>';
  const input = root.querySelector("input")!,
    scope = root.querySelector("select")!;
  const button = (cls: string) => root.querySelector<HTMLButtonElement>("." + cls)!;
  const card = root.querySelector<HTMLElement>(".reference-card")!,
    name = root.querySelector<HTMLElement>(".reference-name")!;
  const thumb = root.querySelector<HTMLElement>(".thumb")!,
    status = root.querySelector<HTMLElement>("[role=status]")!;
  let selected: File | undefined,
    mime = "",
    url = "",
    control: AbortController | undefined;
  input.accept = Object.keys(formats)
    .map((k) => "." + k)
    .join(",");
  function clear() {
    if (url) URL.revokeObjectURL(url);
    url = "";
    input.value = "";
    selected = undefined;
    scope.value = "edit";
    card.hidden = scope.hidden = true;
    button("attach").hidden = false;
    thumb.replaceChildren();
    status.textContent = "";
  }
  button("attach").onclick = () => input.click();
  button("remove").onclick = () => {
    clear();
    update();
  };
  button("abort").onclick = () => control?.abort();
  input.onchange = () => {
    const file = input.files?.[0];
    if (!file) return;
    clear();
    mime = formats[file.name.split(".").pop()!.toLowerCase()];
    if (!mime || !file.size || file.size > 2 * 1024 ** 3) {
      status.textContent = "请选择支持的图片或视频，大小须在 2 GiB 以内。";
      update();
      return;
    }
    selected = file;
    card.hidden = false;
    scope.hidden = !edit;
    button("attach").hidden = true;
    name.textContent = file.name;
    name.title = file.name;
    const preview = mime.startsWith("video")
      ? document.createElement("video")
      : document.createElement("img");
    if (preview instanceof HTMLVideoElement) {
      preview.muted = true;
      preview.preload = "metadata";
    } else preview.alt = "";
    url = URL.createObjectURL(file);
    preview.src = url;
    thumb.append(preview);
    update();
  };
  function lock(disabled: boolean) {
    input.disabled = scope.disabled = button("attach").disabled = button("remove").disabled = disabled;
  }
  async function prepare(base: string): Promise<Attachment | undefined> {
    if (!selected) return;
    const job = crypto.randomUUID(),
      endpoint = base + "/references/" + job;
    control = new AbortController();
    const { signal } = control;
    const stop = () => {
      control?.abort();
    };
    window.addEventListener("pagehide", stop);
    button("abort").hidden = false;
    status.textContent = "正在上传参考资料…";
    async function read(response: Response) {
      const s = await response.json();
      if (!response.ok || s.phase === "failed") {
        if (s.error?.includes("fetch failed")) throw Error("观测服务连接失败，请检查 MCP 地址和转发后重试。");
        throw Error(s.error || "参考资料处理失败。");
      }
      if (s.phase === "cancelled") throw Error("已取消处理。");
      return s;
    }
    try {
      let s = await read(
        await fetch(endpoint, { method: "PUT", headers: { "Content-Type": mime }, body: selected, signal }),
      );
      while (s.phase !== "complete") {
        if (s.phase === "inference") status.textContent = "正在估计深度与语义…";
        if (s.phase === "download")
          status.textContent = "正在校验观测文件 " + (s.completed ?? 0) + " / " + s.totalFiles;
        await new Promise((r) => setTimeout(r, 650));
        s = await read(await fetch(endpoint, { signal, cache: "no-store" }));
      }
      signal.throwIfAborted();
      status.textContent = "观测已就绪";
      const media = s.result.kind === "image" ? "图片" : "视频";
      const label = "参考" + media + " · " + scope.selectedOptions[0].textContent + " · " + s.result.id;
      return { job, label, scope: scope.value === "rebuild" ? "rebuild" : "edit" };
    } catch (e) {
      void fetch(endpoint, { method: "DELETE", keepalive: true }).catch(() => {});
      status.textContent = "";
      if (signal.aborted) throw Error("已取消处理，可重新提交。");
      throw e;
    } finally {
      control = undefined;
      button("abort").hidden = true;
      window.removeEventListener("pagehide", stop);
    }
  }
  return {
    clear,
    lock,
    prepare,
    get file() {
      return selected;
    },
  };
}
