import { ModelCard } from "../browser/ui/ModelCard.tsx";
import { WorldFolderCard, showWorldFolder } from "../browser/ui/WorldFolderCard.tsx";
import { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { FolderOpen, Folder, Plus, ChevronRight } from "lucide-react";
import "./projects.css";
type Entry = { name: string; root: string; id: string };
declare global {
  interface Window {
    projects: {
      subscribe(fn: () => void): () => void;
      list(): Promise<{ items: Entry[]; dev: boolean }>;
      open(id: string): Promise<string | undefined>;
    };
  }
}
function displayPath(root: string) {
  if (root.length <= 44) return root;
  const parts = root.split(/[/\\]/);
  let suffix = parts.slice(-3).join(" / ");
  if (suffix.length > 38) suffix = parts.slice(-2).join(" / ");
  return parts[0] + " / … / " + suffix;
}
function Projects() {
  const [items, setItems] = useState<Entry[]>([]),
    [dev, setDev] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let generation = 0;
    const message = "无法读取最近世界，请检查 recent-worlds.json。";
    const refresh = async () => {
      const id = ++generation;
      try {
        const r = await window.projects.list();
        if (id !== generation) return;
        setItems(r.items);
        setDev(r.dev);
        setError((e) => (e === message ? "" : e));
      } catch {
        if (id === generation) setError(message);
      }
    };
    const off = window.projects.subscribe(refresh);
    window.addEventListener("focus", refresh);
    void refresh();
    return () => {
      generation++;
      off();
      window.removeEventListener("focus", refresh);
    };
  }, []);
  async function open(id: string) {
    setBusy(true);
    setError("");
    try {
      setError((await window.projects.open(id)) || "");
    } catch {
      setError("无法打开这个世界，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main>
      <WorldFolderCard />
      <ModelCard home />
      <section aria-labelledby="heading">
        <header>
          <img src="worldsplice.svg" width="40" height="40" alt="" />
          <div className="brand">WorldSplice</div>
        </header>
        <h1 id="heading">打开一个世界</h1>
        <p>选择世界文件夹，或从新世界开始。</p>
        <div className="actions">
          <button disabled={busy} onClick={() => open("folder")}>
            <FolderOpen />
            打开世界
          </button>
          <button disabled={busy} onClick={showWorldFolder}>
            <Plus />
            创建世界
          </button>
        </div>
        {!dev && (
          <button className="example" disabled={busy} onClick={() => open("sample")}>
            打开示例
          </button>
        )}
        {items.length > 0 && (
          <aside>
            <h2>最近世界</h2>
            {items.map((item) => (
              <button
                className="recent"
                disabled={busy}
                key={item.id}
                title={item.root}
                onClick={() => open(item.id)}
              >
                <Folder />
                <span>
                  <strong>{item.name}</strong>
                  <small>{displayPath(item.root)}</small>
                </span>
                <ChevronRight />
              </button>
            ))}
          </aside>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Projects />);
