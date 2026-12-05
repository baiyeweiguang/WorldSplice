import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Sidebar, WorkspaceHeading } from "./ui/Shell.tsx";
import { ScenePreview, Channels } from "./ui/Scene.tsx";
import { Agent } from "./ui/Agent.tsx";
import { Dialogs } from "./ui/Dialogs.tsx";
import "./style.css";
function Workbench() {
  return (
    <>
      <div className="studio">
        <Sidebar />
        <main>
          <WorkspaceHeading />
          <div className="workspace">
            <div className="world-panel">
              <ScenePreview />
              <Channels />
              <p id="error" role="alert" />
            </div>
            <Agent />
          </div>
        </main>
      </div>
      <Dialogs />
    </>
  );
}
// Mount stable DOM hosts before binding the game, terminal and workspace controllers.
const root = createRoot(document.getElementById("root")!);
flushSync(() => root.render(<Workbench />));
const canvas = document.querySelector<HTMLCanvasElement>("#world-view")!;
// 采集页面只加载可由 CLI 驱动的采集入口，普通页面启动交互预览和工作区。
if (new URLSearchParams(location.search).has("capture")) {
  const { installCapture } = await import("./capture.ts");
  installCapture(canvas);
} else {
  const [{ startPreview }, { startWorkspace }] = await Promise.all([
    import("./preview.ts"),
    import("./agent-chat.ts"),
  ]);
  startWorkspace(startPreview(canvas));
}
