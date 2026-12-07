import { useEffect, useState } from "react";

type Entry = { id: string; name: string; root: string };
type History = { items: Entry[]; selected?: string; dev: boolean };
type HistoryAPI = { list(): Promise<History>; subscribe(refresh: () => void): () => void };

declare global {
  interface Window {
    projects: HistoryAPI & { open(id: string): Promise<string | undefined> };
    worldDesktop?: HistoryAPI & {
      home(create?: boolean): Promise<void>;
      openRecent(id: string): Promise<string | undefined>;
    };
  }
}

export function useRecentProjects(api?: HistoryAPI) {
  const [history, setHistory] = useState<History>({ items: [], dev: false });
  const [error, setError] = useState("");
  useEffect(() => {
    if (!api) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      try {
        const next = await api.list();
        if (request === generation) {
          setHistory(next);
          setError("");
        }
      } catch {
        if (request === generation) setError("无法读取最近世界，请检查 recent-worlds.json。");
      }
    };
    const off = api.subscribe(refresh);
    window.addEventListener("focus", refresh);
    void refresh();
    return () => {
      generation++;
      off();
      window.removeEventListener("focus", refresh);
    };
  }, [api]);
  return { ...history, error };
}
