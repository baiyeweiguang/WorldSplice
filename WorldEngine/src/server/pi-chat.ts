import { existsSync } from "node:fs";
import { z } from "zod";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "../../../WorldAgent/pi/packages/coding-agent/dist/index.js";
import { piSdkUrl } from "./pi-sdk.ts";
import type { ChatEntry, ChatEvent, ChatMessage, ChatQuestion, ChatStatus } from "../browser/protocol.ts";
import { piLaunch } from "./pi-launch.ts";

type RpcMessage = {
  role: string;
  content?: string | { type: string; text?: string }[];
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  durationMs?: number;
  details?: unknown;
};

type RpcEvent =
  | { type: "message_update"; assistantMessageEvent: { type: string; delta?: string } }
  | { type: "message_end"; message: RpcMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: Pick<RpcMessage, "content" | "details">; isError: boolean; durationMs?: number }
  | { type: "queue_update"; steering: string[] }
  | { type: "compaction_start" | "compaction_end" }
  | { type: "agent_settled"; aborted: boolean };

type Model = { provider: string; id: string; api: string };
type PromptDisposition = "started" | "queued" | "handled";

interface PiRpcClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  getState(): Promise<{ model?: Model }>;
  getMessages(): Promise<RpcMessage[]>;
  prompt(message: string, images?: undefined, streamingBehavior?: "steer"): Promise<PromptDisposition>;
  steer(message: string): Promise<Exclude<PromptDisposition, "started">>;
  clearQueue(): Promise<{ steering: string[]; followUp: string[] }>;
  abort(): Promise<void>;
  onEvent(listener: (event: RpcEvent) => void): () => void;
  onExtensionUIRequest(listener: (request: RpcExtensionUIRequest) => void): () => void;
  respondToExtensionUI(response: RpcExtensionUIResponse): Promise<void>;
}

type PiModule = { RpcClient: new (options: { cliPath: string; cwd: string; args: string[] }) => PiRpcClient };

const questionResult = z.object({ answers: z.array(z.object({ question: z.string(), answer: z.string().nullable() })) });

function questionMessages(toolName: string, details: unknown): ChatMessage[] | undefined {
  if (toolName !== "ask_user") return;
  const result = questionResult.safeParse(details);
  if (!result.success) return;
  const messages: ChatMessage[] = [];
  for (const { question, answer } of result.data.answers) {
    messages.push({ role: "assistant", text: question });
    if (answer !== null) messages.push({ role: "user", text: answer });
  }
  return messages;
}

function messageText(message: Pick<RpcMessage, "content">): string {
  return typeof message.content === "string" ? message.content
    : message.content?.filter(({ type }) => type === "text").map(({ text }) => text).join("\n") ?? "";
}

export function userText(text: string): string {
  return text.replace(/\n\n\[WorldSplice observation\] \{[^\n]*\}$/, "").replace(/\n\n\[WorldSplice reference\] \{[^\n]*\}$/, "")
    .replace(/\n\n\[Attachment\] (\{[^\n]*\})$/, (original, metadata) => {
      try { return "\n\n附件 · " + JSON.parse(metadata).name; } catch { return original; }
    });
}

/** 将 Pi 会话恢复为网页消息和工具记录，用户可见文本去掉附带的视口观察数据。 */
function chatHistory(messages: RpcMessage[]): ChatEntry[] {
  const timeline: ChatEntry[] = [];
  for (const message of messages) {
    if (message.role === "user" || message.role === "assistant") {
      const text = messageText(message);
      if (text) timeline.push({ role: message.role, text: message.role === "user" ? userText(text) : text });
    } else if (message.role === "toolResult" && message.toolCallId && message.toolName) {
      const clarification = questionMessages(message.toolName, message.details);
      if (clarification) {
        timeline.push(...clarification);
        continue;
      }
      timeline.push({
        role: "tool",
        tool: {
          id: message.toolCallId, name: message.toolName, state: message.isError ? "error" : "success",
          durationMs: message.durationMs,
          diagnostic: message.isError && message.toolName === "world_patch" ? messageText(message).slice(0, 3000) : undefined,
        },
      });
    }
  }
  return timeline;
}

/** 管理一个工作区的 Pi RPC 进程，将会话状态和流式事件转换为网页协议。 */
export function createPiChat(project: string, workspace: string, env: Record<string, string>) {
  const launch = piLaunch(project, workspace, env);
  // 缓存建立连接的任务，状态查询和消息发送共用同一个 RPC 客户端。
  let connection: Promise<PiRpcClient> | undefined;
  let run: {
    controller: AbortController;
    steer: Promise<((message: string) => Promise<PromptDisposition | undefined>) | undefined>;
    stopped: Promise<string[]>;
  } | undefined;
  let steering: string[] = [];
  let pending: { question: ChatQuestion; reply: (text: string) => Promise<void>; answering: boolean } | undefined;

  async function start(): Promise<PiRpcClient> {
    const { RpcClient } = await import(await piSdkUrl(launch.sdkPath)) as PiModule;
    const client = new RpcClient(launch);
    try {
      await client.start();
      return client;
    } catch (error) {
      await client.stop();
      throw error;
    }
  }

  async function close(): Promise<void> {
    run?.controller.abort();
    const opening = connection;
    connection = undefined;
    if (opening) await opening.then((client) => client.stop(), () => {});
  }

  async function connect() {
    const opening = connection ??= start();
    try {
      const client = await opening;
      const { model } = await client.getState();
      return { client, model: model?.api === "unknown" ? undefined : model };
    } catch (error) {
      if (connection === opening) await close();
      throw error;
    }
  }

  async function status(): Promise<ChatStatus> {
    if (!existsSync(launch.cliPath) || !existsSync(launch.sdkPath)) return { status: "missing" };
    try {
      const { client, model } = await connect();
      const messages = chatHistory(await client.getMessages());
      if (!model) return { status: "no-model", messages };
      const busy = Boolean(run);
      return { status: "ready", model: `${model.provider}/${model.id}`, busy, messages, steering, question: pending?.question };
    } catch (error) {
      console.error("Pi 聊天连接失败", error);
      return { status: "offline" };
    }
  }

  async function answer(id: string, text: string): Promise<"accepted" | "stale" | "invalid-choice"> {
    const request = pending;
    if (!request || request.question.id !== id || request.answering || run?.controller.signal.aborted) return "stale";
    if (request.question.options && !request.question.options.includes(text)) return "invalid-choice";
    request.answering = true;
    try {
      await request.reply(text);
      if (pending === request) pending = undefined;
      return "accepted";
    } catch (error) {
      request.answering = false;
      throw error;
    }
  }

  async function prompt(message: string, emit: (event: ChatEvent) => void): Promise<void> {
    const active = new AbortController();
    const steerReady = Promise.withResolvers<((text: string) => Promise<PromptDisposition | undefined>) | undefined>();
    const stopped = Promise.withResolvers<string[]>();
    run = { controller: active, steer: steerReady.promise, stopped: stopped.promise };
    let drafts: string[] = [];
    try {
      const { client, model } = await connect();
      if (!model) {
        emit({ type: "error", message: "请在网页中用 /login 配置模型。" });
        return;
      }
      if (active.signal.aborted) {
        emit({ type: "done", aborted: true });
        return;
      }
      // 普通模型回复可能含多次工具调用，等 agent_settled 事件标记整轮完成。
      const settled = Promise.withResolvers<boolean>();
      let modelError = "";
      let asking: string | undefined;
      let compacting = false;
      let submissions = 0;
      let turns = 0;
      let aborted = false;
      let accepting = true;
      function settleWhenIdle() {
        if (submissions || turns > 0) return;
        accepting = false;
        settled.resolve(aborted || active.signal.aborted);
      }
      const abortAgent = () => { void client.abort().catch(settled.reject); };
      async function submit(text: string, behavior?: "steer") {
        submissions++;
        try {
          // Pi's prompt path queues while streaming and can start a turn at the idle boundary.
          const disposition = await (behavior && compacting ? client.steer(text) : client.prompt(text, undefined, behavior));
          if (disposition === "started") {
            turns++;
            if (active.signal.aborted) abortAgent();
          }
          return disposition;
        } finally {
          submissions--;
          settleWhenIdle();
        }
      }
      const unsubscribeQuestions = client.onExtensionUIRequest(request => {
        if (active.signal.aborted || (request.method !== "input" && request.method !== "select")) return;
        const question = { id: request.id, text: request.title, options: request.method === "select" ? request.options : undefined };
        pending = {
          question,
          reply: value => client.respondToExtensionUI({ type: "extension_ui_response", id: request.id, value }),
          answering: false,
        };
        emit({ type: "question", question });
      });
      const unsubscribe = client.onEvent((event) => {
        switch (event.type) {
          case "message_update": {
            const update = event.assistantMessageEvent;
            if (update.type === "text_delta" && update.delta) emit({ type: "delta", text: update.delta });
            break;
          }
          case "message_end":
            if (event.message.role === "assistant") {
              emit({ type: "message", text: messageText(event.message) });
              modelError = event.message.stopReason === "error" ? event.message.errorMessage || "Model error" : "";
            } else if (event.message.role === "user") {
              emit({ type: "user", text: userText(messageText(event.message)) });
            }
            break;
          case "queue_update":
            steering = event.steering.map(userText);
            emit({ type: "steering", messages: steering });
            break;
          case "compaction_start":
            compacting = true;
            break;
          case "compaction_end":
            compacting = false;
            break;
          case "tool_execution_start":
            if (event.toolName === "ask_user") {
              asking = event.toolCallId;
              break;
            }
            emit({ type: "tool", tool: { id: event.toolCallId, name: event.toolName, state: "running" } });
            break;
          case "tool_execution_end":
            if (event.toolCallId === asking) {
              asking = undefined;
              pending = undefined;
              const clarification = questionMessages(event.toolName, event.result.details);
              if (clarification) {
                emit({ type: "question-result", messages: clarification });
                break;
              }
            }
            emit({
              type: "tool",
              tool: {
                id: event.toolCallId, name: event.toolName, state: event.isError ? "error" : "success",
                durationMs: event.durationMs,
                diagnostic: event.isError && event.toolName === "world_patch" ? messageText(event.result).slice(0, 3000) : undefined,
              },
            });
            break;
          case "agent_settled":
            turns--;
            aborted ||= event.aborted;
            settleWhenIdle();
            break;
        }
      });
      const accepted = submit(message);
      steerReady.resolve(async text => {
        if (await accepted.catch(() => undefined) !== "started" || !accepting || active.signal.aborted) return;
        return submit(text, "steer");
      });
      active.signal.addEventListener("abort", () => {
        if (turns > 0) abortAgent();
      }, { once: true });
      // Detect a child exit even if Pi stops sending session events.
      let checking = false;
      const probe = setInterval(() => {
        if (checking) return;
        checking = true;
        void client.getState().catch(settled.reject).finally(() => { checking = false; });
      }, 3_000);
      try {
        const [, wasAborted] = await Promise.all([accepted, settled.promise]);
        if (wasAborted && steering.length) {
          const queued = await client.clearQueue();
          drafts = [...queued.steering, ...queued.followUp].map(userText);
        }
        if (modelError && !wasAborted) {
          console.error("Pi 模型调用失败", modelError);
          emit({ type: "error", message: "模型调用失败。可在终端通过 /model 检查模型，详情见预览服务日志。" });
        }
        emit({ type: "done", aborted: wasAborted });
      } finally {
        clearInterval(probe);
        unsubscribe();
        unsubscribeQuestions();
      }
    } catch (error) {
      console.error("Pi 对话失败", error);
      emit({ type: "error", message: "Pi 对话中断，可以重新连接后再试。" });
    } finally {
      steerReady.resolve(undefined);
      pending = undefined;
      run = undefined;
      stopped.resolve(drafts);
    }
  }

  return {
    status, prompt, answer, close,
    get busy() { return Boolean(run); },
    async steer(message: string) {
      const submit = await run?.steer;
      return submit?.(message);
    },
    abort() {
      const active = run;
      active?.controller.abort();
      return active?.stopped;
    },
  };
}
