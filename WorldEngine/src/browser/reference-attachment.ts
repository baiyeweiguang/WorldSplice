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
export function referenceAttachment(root: HTMLElement, update: () => void) {
  const input = root.querySelector("input")!;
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
    card.hidden = true;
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
    input.disabled = button("attach").disabled = button("remove").disabled = disabled;
  }
  async function post(endpoint: string, message: object, includeFile = true) {
    if (!includeFile || !selected) return fetch(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(message),
    });
    const data = new FormData();
    data.set("message", JSON.stringify(message));
    data.set("attachment", selected.slice(0, selected.size, mime), selected.name);
    const upload = new AbortController();
    control = upload;
    button("abort").hidden = false;
    status.textContent = "正在发送附件…";
    try {
      return await fetch(endpoint, { method: "POST", body: data, signal: upload.signal });
    } catch (error) {
      if (upload.signal.aborted) throw Error("已取消发送。");
      throw error;
    } finally {
      control = undefined;
      button("abort").hidden = true;
      status.textContent = "";
    }
  }
  return { clear, lock, post, get file() { return selected; } };
}
