import {WorldFolderCard} from "./WorldFolderCard.tsx";
import { useState, type ReactNode } from "react";
import {
  PanelRight,
  PanelLeft,
  SquarePen,
  Settings2,
  Box,
  Search,
  ChevronRight,
  Ellipsis,
} from "lucide-react";
import { useRecentProjects } from "./recent-projects.ts";

function Brand() {
  return (
    <div className="brand">
      <img src={import.meta.env.BASE_URL + "worldsplice.svg"} width={30} height={30} alt="" />
      <b>WorldSplice</b>
    </div>
  );
}
export function Masthead() {
  return (
    <div className="mast">
      <Brand />
    </div>
  );
}
export function Heading({
  title,
  subtitle,
  children,
}: {
  name: string;
  title: string;
  subtitle: string;
  children: ReactNode;
}) {
  return (
    <header>
      <div>
        <h1>{title}</h1>
        <p>{subtitle}</p>
      </div>
      {children}
    </header>
  );
}
function WorldList() {
  const desktop = window.worldDesktop;
  const history = useRecentProjects(desktop);
  const [query, set] = useState("");
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState("");
  if (!desktop) return null;
  const { items, selected } = history;
  const results = items.filter(item => (item.name + " " + item.root).toLowerCase().includes(query.trim().toLowerCase()));
  async function open(id: string) {
    if (!desktop || switching || id === selected) return;
    setSwitching(true);
    setError("");
    try {
      setError(await desktop.openRecent(id) || "");
    } catch {
      setError("无法打开这个世界，请检查文件夹是否存在。");
    } finally {
      setSwitching(false);
    }
  }
  return (
    <>
      <label className="search">
        <Search />
        <input
          type="search"
          aria-label="搜索世界"
          placeholder="搜索世界"
          value={query}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <nav aria-label="最近世界">
        <div className="library-title">
          最近世界 <small>{items.length}</small>
        </div>
        {results.map(({id, name, root}) => (
          <button
            key={id}
            disabled={switching}
            onClick={() => void open(id)}
            aria-current={id === selected ? "page" : undefined}
            title={root || name}
          >
            <Box />
            <span>{name}{root && items.some(item => item.id !== id && item.name === name) && <small className="world-location">{root}</small>}</span>
          </button>
        ))}
        {(error || history.error) && <p role="alert">{error || history.error}</p>}
        {query && !results.length && <p>没有匹配的世界</p>}
      </nav>
    </>
  );
}
export function Sidebar() {
  return (
    <><WorldFolderCard/><aside className="sidebar" id="library">
      <Brand />
      <button id="new-world" type="button" aria-haspopup="dialog" disabled>
        <SquarePen />
        <span>创建世界</span>
      </button>
      <WorldList />
      <button id="world-settings" type="button" disabled>
        <Settings2 />
        <span>切换世界</span>
      </button>
    </aside></>
  );
}
function PanelButton({ side }: { side: "left" | "right" }) {
  const [open, set] = useState(true),
    isLeft = side === "left",
    Icon = isLeft ? PanelLeft : PanelRight;
  const label = (open ? "收起" : "展开") + (isLeft ? "最近世界" : "对话");
  return (
    <button
      id={isLeft ? "library-toggle" : "drawer-toggle"}
      aria-controls={isLeft ? "library" : "agent-panel"}
      aria-expanded={open}
      aria-label={label}
      title={label}
      onClick={() => {
        document.body.classList.toggle(isLeft ? "library-closed" : "drawer-closed", open);
        set(!open);
      }}
    >
      <Icon />
    </button>
  );
}
export function WorkspaceHeading() {
  return (
    <header className="workbar">
      <PanelButton side="left" />
      <span>工作区</span>
      <ChevronRight />
      <output id="current-world" aria-label="当前世界" />
      <details
        className="options"
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.currentTarget.open = false;
            e.currentTarget.querySelector("summary")?.focus();
          }
        }}
      >
        <summary aria-label="世界管理" title="世界管理">
          <Ellipsis />
        </summary>
        <div>
          <p id="agent-world-path" />
        </div>
      </details>
      <PanelButton side="right" />
    </header>
  );
}
