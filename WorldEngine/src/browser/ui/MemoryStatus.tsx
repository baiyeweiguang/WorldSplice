import { useEffect, useState, useSyncExternalStore } from "react";
import { BookCheck } from "lucide-react";
import { worldSocketUrl, type MemoryNotice } from "../protocol.ts";
import { watchCurrentWorld, currentWorld } from "./current-world.ts";

export function MemoryStatus() {
  const selected = useSyncExternalStore(watchCurrentWorld, currentWorld);
  return selected ? <LastUpdate key={selected} world={selected} /> : null;
}

function LastUpdate({ world }: { world: string }) {
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  useEffect(() => {
    let socket: WebSocket | undefined,
      retry: ReturnType<typeof setTimeout> | undefined,
      delay = 1000;
    function stop() {
      clearTimeout(retry);
      if (!socket) return;
      socket.onmessage = socket.onclose = null;
      socket.close();
      socket = undefined;
    }
    function connect() {
      if (socket) return;
      socket = new WebSocket(worldSocketUrl(import.meta.env.BASE_URL, world, "chat/memory"));
      socket.onmessage = ({ data }) => {
        const { updatedAt } = JSON.parse(data) as MemoryNotice;
        setUpdatedAt(updatedAt);
        delay = 1000;
      };
      socket.onclose = () => {
        socket = undefined;
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
      };
    }
    connect();
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", connect);
    return () => {
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("pageshow", connect);
      stop();
    };
  }, [world]);
  const date = updatedAt !== null ? new Date(updatedAt) : null;
  return (
    <div className="memory-status" role="status" aria-atomic="true">
      {date && (
        <span key={updatedAt} title={"state.md · 最近更新于 " + date.toLocaleString("zh-CN")}>
          <BookCheck aria-hidden="true" />
          世界记忆已更新
          <time dateTime={date.toISOString()}>
            {date.toLocaleString("zh-CN", {
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit",
              hour12: false,
            })}
          </time>
        </span>
      )}
    </div>
  );
}
