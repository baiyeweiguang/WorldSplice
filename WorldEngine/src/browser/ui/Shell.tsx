import {WorldFolderCard} from "./WorldFolderCard.tsx";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import {
  PanelRight,
  PanelLeft,
  SquarePen,
  Settings2,
  Trash2,
  Box,
  Search,
  ChevronRight,
  Ellipsis,
} from "lucide-react";
import { watchLibrary, librarySnapshot, openWorld } from "./library.ts";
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
  const { ids, selected, disabled } = useSyncExternalStore(watchLibrary, librarySnapshot);
  const [query, set] = useState("");
  const results = ids.filter((id) => id.toLowerCase().includes(query.trim().toLowerCase()));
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
      <nav aria-label="世界库">
        <div className="library-title">
          世界库 <small>{ids.length}</small>
        </div>
        {results.map((id) => (
          <button
            key={id}
            disabled={disabled}
            onClick={() => openWorld(id)}
            aria-current={id === selected ? "page" : undefined}
            title={id}
          >
            <Box />
            <span>{id}</span>
          </button>
        ))}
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
      <button id="world-settings" type="button" aria-haspopup="dialog" disabled>
        <Settings2 />
        <span>根目录设置</span>
      </button>
    </aside></>
  );
}
function PanelButton({ side }: { side: "left" | "right" }) {
  const [open, set] = useState(true),
    isLeft = side === "left",
    Icon = isLeft ? PanelLeft : PanelRight;
  const label = (open ? "收起" : "展开") + (isLeft ? "世界库" : "对话");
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
      <label id="world-picker" hidden>
        <select aria-label="选择世界" id="world-select" disabled />
      </label>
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
          <button type="button" id="delete-world" disabled>
            <Trash2 />
            删除世界
          </button>
        </div>
      </details>
      <PanelButton side="right" />
    </header>
  );
}
