import type { RoundState, Vec3 } from "../world/game-contract.ts";

export const WORLD_API = "api/worlds";
export const WORLD_CONTEXT = "WORLD.md";
export const MAX_CHAT_LENGTH = 16_000;
/** 等待玩家确认重置的时限，单位为毫秒。 */
export const RESET_APPROVAL_TIMEOUT_MS = 60_000;

export function worldSocketUrl(base: string, world: string, route: string): string {
  const url = new URL(`${base}${WORLD_API}/${encodeURIComponent(world)}/${route}`, location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export type TerminalSize = { cols: number; rows: number };

export type TerminalInput =
  | { type: "resize"; cols: number; rows: number }
  | { type: "input"; data: string };

/** 终端的 JSON 控制消息，伪终端输出另用二进制帧传输。 */
export type TerminalEvent =
  | { type: "screen"; cols: number; rows: number }
  | { type: "ready" | "world-changed" }
  | { type: "program"; busy: boolean }
  | { type: "exit"; code: number }
  | { type: "error"; message: string };

export type MemoryNotice = { updatedAt: number | null };

export type ChatMessage = { role: "user" | "assistant"; text: string };

export type ChatObservation = {
  worldId: string;
  revision: number;
  tick: number;
  roundId: string;
  round: RoundState;
  playing: boolean;
  camera: Vec3;
  forward: Vec3;
  player?: Vec3;
  selectedId?: string;
};

export type ChatTool = {
  id: string;
  name: string;
  state: "running" | "success" | "error" | "interrupted";
  durationMs?: number;
  diagnostic?: string;
};

export type ChatEntry = ChatMessage | { role: "tool"; tool: ChatTool };
export type ChatQuestion = { id: string; text: string; options?: string[] };

export type ChatStatus =
  | { status: "ready"; model: string; busy: boolean; messages: ChatEntry[]; steering: string[]; openingPrompt?: string; question?: ChatQuestion }
  | { status: "no-model"; messages: ChatEntry[] }
  | { status: "missing" | "offline" | "terminal" };

/** 聊天回复流中的逐行事件，包括文本增量、完成消息和工具状态。 */
export type ChatEvent =
  | { type: "delta" | "message"; text: string }
  | { type: "user"; text: string }
  | { type: "steering"; messages: string[] }
  | { type: "tool"; tool: ChatTool }
  | { type: "question"; question: ChatQuestion }
  | { type: "question-result"; messages: ChatMessage[] }
  | { type: "done"; aborted: boolean }
  | { type: "error"; message: string };

/** 截图相机的世界坐标（米）和垂直视场角（度）。 */
export type Viewpoint = { position: [number, number, number]; target: [number, number, number]; fovDegrees: number };
export type ActivationMode = "current" | "in-place" | "replacement" | "legacy";
export type RevisionActivation = { activeRevision: number; activation: ActivationMode };
/** 重置确认绑定到提出请求时的存档修订和请求 ID。 */
export type ResetApproval = { type: "confirm-reset"; id: string; reason: string; revision: number };
