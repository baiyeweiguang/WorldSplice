import "./style.css";

const canvas = document.querySelector<HTMLCanvasElement>("#world-view")!;
// 采集页面只加载可由 CLI 驱动的采集入口，普通页面启动交互预览和工作区。
if (new URLSearchParams(location.search).has("capture")) {
  const { installCapture } = await import("./capture.ts");
  installCapture(canvas);
} else {
  const [{ startPreview }, { startWorkspace }] = await Promise.all([import("./preview.ts"), import("./agent-chat.ts")]);
  const drawer = document.querySelector<HTMLButtonElement>("#drawer-toggle")!;
  drawer.onclick = () => {
    const closed = document.body.classList.toggle("drawer-closed");
    drawer.setAttribute("aria-expanded", String(!closed));
    drawer.textContent = closed ? "打开对话" : "收起对话";
  };
  startWorkspace(startPreview(canvas));
}
