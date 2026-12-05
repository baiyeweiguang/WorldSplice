import {
  memo,
  lazy,
  Suspense,
  useSyncExternalStore,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Box,
  ArrowUpRight,
  ArrowDown,
  Layers3,
  MousePointer2,
  Check,
  Terminal,
  Paperclip,
  ChevronDown,
} from "lucide-react";
import type { ChatTool } from "../protocol.ts";
import { subscribe, snapshot } from "./conversation.ts";

export function Attachment({ id }: { id: string }) {
  return (
    <div id={id} className="reference-attachment">
      <input type="file" aria-label="选择参考图片或视频" hidden />
      <button type="button" className="attach">
        <Paperclip />
        参考图片或视频
      </button>
      <div className="reference-card" hidden>
        <span className="thumb" />
        <span className="reference-name" />
        <button type="button" className="remove">
          移除
        </button>
      </div>
      <select aria-label="修改范围" hidden>
        <option value="edit">按描述增改</option>
        <option value="rebuild">整体重建</option>
      </select>
      <span role="status" />
      <button type="button" className="abort" hidden>
        取消处理
      </button>
    </div>
  );
}

const Answer = memo(lazy(() => import("./Answer.tsx")));
const suggestions = [
  [Layers3, "分析当前场景", "分析当前世界的空间布局和主要实体，给我一些改进建议。"],
  [Box, "添加场景物体", "在当前场景中添加一个可编辑的物体，我想添加的是"],
  [MousePointer2, "设计交互玩法", "根据当前场景设计一个简单的交互玩法，先和我讨论方案。"],
] as const;
function Welcome() {
  return (
    <section id="chat-empty">
      <div className="empty-icon">
        <Box />
      </div>
      <h3>想对这个世界做些什么？</h3>
      <p>从一个想法开始，也可以附上参考素材。</p>
      <div className="suggestions">
        {suggestions.map(([Icon, label, value]) => (
          <button
            type="button"
            key={label}
            onClick={() => {
              const el = document.querySelector<HTMLTextAreaElement>("#agent-input");
              if (!el || el.hidden || el.readOnly || el.disabled) return;
              el.setRangeText(value, el.selectionStart, el.selectionEnd, "end");
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.focus();
            }}
          >
            <Icon />
            <span>{label}</span>
            <ArrowUpRight />
          </button>
        ))}
      </div>
    </section>
  );
}
const labels = { running: "执行中", success: "已完成", interrupted: "已中断", error: "失败" };
function Tool({ tool: t }: { tool: ChatTool }) {
  return (
    <div className="chat-tool" data-state={t.state}>
      <code>{t.name}</code>
      <span>
        {labels[t.state]}
        {t.durationMs !== undefined &&
          " · " +
            (t.durationMs < 1000
              ? Math.round(t.durationMs) + " ms"
              : (t.durationMs / 1000).toFixed(1) + " 秒")}
      </span>
      {t.diagnostic && <pre>{t.diagnostic}</pre>}
    </div>
  );
}
function ToolGroup({ tools }: { tools: ChatTool[] }) {
  const last = tools.at(-1)!;
  const errors = tools.filter((t) => t.state === "error" || t.state === "interrupted").length;
  return (
    <details className="tool-group">
      <summary>
        {last.state === "success" && !errors ? <Check /> : <Terminal />}工具记录 · {tools.length}
        <small>{errors ? errors + " 项异常" : labels[last.state]}</small>
        <ChevronDown />
      </summary>
      {tools.map((t, i) => (
        <Tool key={i} tool={t} />
      ))}
    </details>
  );
}
export function ChatLog() {
  const entries = useSyncExternalStore(subscribe, snapshot);
  const ref = useRef<HTMLDivElement>(null),
    follow = useRef(true);
  const [away, setAway] = useState(false);
  function bottom() {
    const el = ref.current!;
    el.scrollTop = el.scrollHeight;
    follow.current = true;
    setAway(false);
  }
  useLayoutEffect(() => {
    if (!entries.length || follow.current) bottom();
  }, [entries]);
  useLayoutEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => {
      if (follow.current) bottom();
    });
    ro.observe(el);
    ro.observe(el.firstElementChild!);
    return () => ro.disconnect();
  }, []);
  const nodes: ReactNode[] = [];
  for (let i = 0; i < entries.length; ) {
    const entry = entries[i],
      key = i++;
    if (entry.role === "tool") {
      const tools = [entry.tool];
      while (i < entries.length) {
        const next = entries[i];
        if (next.role !== "tool") break;
        tools.push(next.tool);
        i++;
      }
      nodes.push(<ToolGroup tools={tools} key={key} />);
    } else
      nodes.push(
        <article key={key} className={"chat-message " + entry.role}>
          <span>{entry.role === "assistant" ? "World Agent" : "你"}</span>
          {entry.role === "assistant" ? (
            <Suspense fallback={<p>{entry.text}</p>}>
              <Answer text={entry.text} />
            </Suspense>
          ) : (
            <p>{entry.text}</p>
          )}
        </article>,
      );
  }
  return (
    <div className="history">
      <div
        ref={ref}
        id="agent-messages"
        className="chat-log"
        role="log"
        aria-label="对话"
        onScroll={(e) => {
          const l = e.currentTarget;
          follow.current = l.scrollHeight - l.clientHeight - l.scrollTop < 48;
          setAway(!follow.current);
        }}
      >
        <div className="chat-content">{nodes.length ? nodes : <Welcome />}</div>
      </div>
      {away && !!entries.length && (
        <button className="jump" type="button" onClick={bottom} aria-label="跳到最新消息">
          <ArrowDown />
        </button>
      )}
    </div>
  );
}
