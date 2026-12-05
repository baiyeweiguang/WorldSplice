import type { ChatEntry, ChatMessage, ChatTool } from "../protocol.ts";

// One active workspace per page. Transport publishes immutable snapshots for React.
let entries: ChatEntry[] = [];
const listeners = new Set<() => void>();
export function subscribe(f: () => void) {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}
export const snapshot = () => entries;
let generation = 0;
function publish(next: ChatEntry[]) {
  entries = next;
  listeners.forEach((f) => f());
}
export function renderMessages(messages: ChatEntry[]) {
  generation++;
  publish(messages);
}
function insert(entry: ChatEntry) {
  const index = entries.length,
    version = generation;
  publish([...entries, entry]);
  return (next: ChatEntry) => {
    if (version !== generation) return;
    const copy = entries.slice();
    copy[index] = next;
    publish(copy);
  };
}
export function append(message: ChatMessage) {
  const update = insert(message);
  let text = message.text;
  return {
    add(delta: string) {
      text += delta;
      update({ ...message, text });
    },
    replace(full: string) {
      text = full;
      update({ ...message, text });
    },
  };
}
export function appendTool(tool: ChatTool) {
  const set = insert({ role: "tool", tool });
  const update = (next: ChatTool) => {
    tool = next;
    set({ role: "tool", tool });
  };
  return {
    update,
    interrupt() {
      if (tool.state === "running") update({ ...tool, state: "interrupted" });
    },
  };
}
