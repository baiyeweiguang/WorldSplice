import { referenceAttachment, type Attachment } from "./reference-attachment.ts";
import { MAX_CHAT_LENGTH, WORLD_API, type ChatEntry, type ChatEvent, type ChatMessage, type ChatQuestion, type ChatStatus, type ChatTool } from "./protocol.ts";
import type { createAgentTerminal } from "./agent-terminal.ts";
import type { Preview } from "./preview.ts";

const api = `${import.meta.env.BASE_URL}${WORLD_API}`;
const toolLabels: Record<ChatTool["state"], string> = {
  running: "执行中",
  success: "已完成",
  error: "失败",
  interrupted: "已中断",
};

/** 把聊天回复的字节流解码为逐行 JSON 事件，保留跨数据块的半行。 */
async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      const lines = (pending + decoder.decode(value, { stream: !done })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) if (line) yield JSON.parse(line) as ChatEvent;
      if (done) break;
    }
    if (pending) throw new Error("回复流中断。");
  } finally {
    reader.releaseLock();
  }
}

/** 接管工作区选择、网页聊天和 Pi 终端切换，并同步场景预览。 */
export function startWorkspace(preview?: Preview): void {
  const panel = document.querySelector<HTMLElement>("#agent-panel")!;
  const chatPane = document.querySelector<HTMLDivElement>("#chat-pane")!;
  const terminalPane = document.querySelector<HTMLDivElement>("#terminal-pane")!;
  const worldPicker = document.querySelector<HTMLLabelElement>("#world-picker")!;
  const worlds = document.querySelector<HTMLSelectElement>("#world-select")!;
  const createButton = document.querySelector<HTMLButtonElement>("#new-world")!;
  const dialog = document.querySelector<HTMLDialogElement>("#create-world")!;
  const description = document.querySelector<HTMLTextAreaElement>("#world-description")!;
  const createForm = document.querySelector<HTMLFormElement>("#create-form")!;
  const createStatus = document.querySelector<HTMLElement>("#create-status")!;
  const cancel = document.querySelector<HTMLButtonElement>("#create-cancel")!;
  const submit = document.querySelector<HTMLButtonElement>("#create-submit")!;
  const remove = document.querySelector<HTMLButtonElement>("#delete-world")!;
  const settings = document.querySelector<HTMLButtonElement>("#world-settings")!;
  const rootDialog = document.querySelector<HTMLDialogElement>("#root-dialog")!;
  const rootPath = document.querySelector<HTMLInputElement>("#root-path")!;
  const rootError = document.querySelector<HTMLElement>("#root-error")!;
  let library = "";
  let creating = false;
  description.maxLength = MAX_CHAT_LENGTH;
  const status = document.querySelector<HTMLParagraphElement>("#agent-status")!;
  const worldPath = document.querySelector<HTMLParagraphElement>("#agent-world-path")!;
  const log = document.querySelector<HTMLDivElement>("#agent-messages")!;
  const empty = document.querySelector<HTMLParagraphElement>("#chat-empty")!;
  const form = document.querySelector<HTMLFormElement>("#agent-form")!;
  const questionCard = document.querySelector<HTMLElement>("#agent-question")!;
  const questionText = document.querySelector<HTMLParagraphElement>("#agent-question-text")!;
  const choices = document.querySelector<HTMLFieldSetElement>("#agent-question-options")!;
  const input = document.querySelector<HTMLTextAreaElement>("#agent-input")!;
  const answer = document.querySelector<HTMLTextAreaElement>("#agent-answer")!;
  const send = document.querySelector<HTMLButtonElement>("#agent-send")!;
  const stop = document.querySelector<HTMLButtonElement>("#agent-stop")!;
  const feedback = document.querySelector<HTMLParagraphElement>("#agent-feedback")!;
  const steeringQueue = document.querySelector<HTMLUListElement>("#agent-steering")!;
  const login = document.querySelector<HTMLButtonElement>("#agent-login")!;
  const toggle = document.querySelector<HTMLButtonElement>("#agent-toggle")!;
  // 按世界 ID 保存未发送的草稿，来回切换时恢复各自的输入。
  const drafts = new Map<string, string>();
  let selected = "";
  let terminal: ReturnType<typeof createAgentTerminal> | undefined;
  let mode: "chat" | "terminal" = "chat";
  let state: ChatStatus | undefined;
  let question: ChatQuestion | undefined;
  let answering = false;
  let sending = false;
  let streamStarted = false;
  let streamDone: Promise<void> | undefined;
  let submittingSteering = false;
  let stopping = false;
  let stopRequests = 0;
  let switching = false;
  let polling: ReturnType<typeof setTimeout> | undefined;
  let chatLoad = 0;

  let preparing = false;
  const createRef = referenceAttachment(document.querySelector("#create-reference")!, false, controls);
  const chatRoot = document.querySelector<HTMLElement>("#chat-reference")!;
  const chatRef = referenceAttachment(chatRoot, true, controls);

  panel.hidden = false;
  input.maxLength = MAX_CHAT_LENGTH;
  answer.maxLength = MAX_CHAT_LENGTH;

  function questionAnswer(): string {
    return question?.options ? choices.querySelector<HTMLInputElement>("input:checked")?.value ?? "" : answer.value.trim();
  }

  function busy(): boolean {
    return sending || (state?.status === "ready" && state.busy);
  }

  function controls(): void {
    const running = busy();
    const blocked = preparing || creating || !selected || switching;
    chatRoot.hidden = Boolean(question);
    createRef.lock(creating);
    description.required = !createRef.file;
    chatRef.lock(blocked || running || submittingSteering);
    input.readOnly = preparing;
    send.disabled = question ? !selected || answering || stopping || !questionAnswer()
      : blocked || stopping || submittingSteering || (sending && !streamStarted) || !input.value.trim();
    choices.disabled = answering || stopping;
    send.textContent = question ? (answering ? "提交中…" : "回复问题") : running ? "追加指令" : "发送";
    input.placeholder = running ? "追加指令，Agent 会在进入下一步前读取…" : "描述你想改变的世界…";
    stop.hidden = !running;
    stop.disabled = stopping;
    toggle.disabled = blocked || running || submittingSteering;
    createButton.disabled = preparing || creating || running || switching || submittingSteering;
    remove.disabled = !selected || createButton.disabled;
    settings.disabled = !library || createButton.disabled;
    worlds.disabled = preparing || !selected || creating || sending || switching || submittingSteering || stopping;
    login.hidden = mode !== "chat" || state?.status !== "no-model";
    login.disabled = blocked || running;
    toggle.textContent = mode === "chat" ? "Pi 终端" : "返回聊天";
    toggle.setAttribute("aria-expanded", String(mode === "terminal"));
  }

  function showSteering(messages: string[]): void {
    steeringQueue.hidden = !messages.length;
    steeringQueue.replaceChildren(...messages.map(message => {
      const item = document.createElement("li");
      item.textContent = "待送达 · " + message;
      return item;
    }));
  }

  function showQuestion(next?: ChatQuestion): void {
    if (question?.id === next?.id) return;
    const hasFocus = form.contains(document.activeElement) || document.activeElement === document.body;
    question = next;
    answering = false;
    questionCard.hidden = !next;
    questionText.textContent = next?.text ?? "";
    const options = next?.options;
    choices.hidden = !options;
    choices.replaceChildren();
    options?.forEach((value, index) => {
      const label = document.createElement("label");
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "agent-question-choice";
      radio.value = value;
      label.append(radio, `${index + 1}. ${value}`);
      choices.append(label);
    });
    input.hidden = input.disabled = Boolean(next);
    answer.hidden = answer.disabled = !next || Boolean(options);
    answer.value = "";
    controls();
    if (hasFocus && !document.pointerLockElement) {
      const first = options ? choices.querySelector<HTMLInputElement>("input") : next ? answer : input;
      first?.focus({ preventScroll: true });
    }
  }

  function append({ role, text }: ChatMessage): HTMLParagraphElement {
    empty.hidden = true;
    const article = document.createElement("article");
    article.className = `chat-message ${role}`;
    const author = document.createElement("span");
    author.textContent = role === "user" ? "你" : "World Agent";
    const content = document.createElement("p");
    content.textContent = text;
    article.append(author, content);
    log.append(article);
    return content;
  }

  function appendTool(tool: ChatTool) {
    empty.hidden = true;
    const row = document.createElement("div");
    row.className = "chat-tool";
    const name = document.createElement("code");
    name.textContent = tool.name;
    const state = document.createElement("span");
    const diagnostic = document.createElement("pre");
    row.append(name, state, diagnostic);
    log.append(row);

    function setState({state: status, durationMs, diagnostic: detail}: ChatTool): void {
      diagnostic.hidden = !detail;
      diagnostic.textContent = detail ?? "";
      row.dataset.state = status;
      const label = toolLabels[status];
      if (durationMs === undefined) {
        state.textContent = label;
        return;
      }
      const duration = durationMs < 1_000 ? `${Math.round(durationMs)} ms` : `${(durationMs / 1_000).toFixed(1)} 秒`;
      state.textContent = `${label} · ${duration}`;
    }

    setState(tool);
    return {
      update(next: ChatTool) { setState(next); },
      interrupt() { if (row.dataset.state === "running") setState({...tool, state:"interrupted"}); },
    };
  }

  function renderMessages(messages: ChatEntry[]): void {
    const scrollTop = log.scrollTop;
    const follow = log.scrollHeight - scrollTop - log.clientHeight < 48;
    log.replaceChildren(empty);
    empty.hidden = messages.length > 0;
    for (const message of messages) {
      if (message.role === "tool") appendTool(message.tool);
      else append(message);
    }
    log.scrollTop = follow ? log.scrollHeight : scrollTop;
  }

  /** 从 Pi 会话恢复消息及工具记录，回复进行中时轮询状态。 */
  async function loadChat(): Promise<void> {
    clearTimeout(polling);
    const request = ++chatLoad;
    const id = selected;
    if (!state) status.textContent = "正在连接 Pi…";
    controls();
    try {
      const response = await fetch(`${api}/${id}/chat/status`);
      if (!response.ok) throw new Error("聊天连接失败。");
      const next = await response.json() as ChatStatus;
      if (request !== chatLoad || selected !== id || mode !== "chat" || sending) return;
      state = next;
      showQuestion(next.status === "ready" ? next.question : undefined);
      showSteering(next.status === "ready" ? next.steering ?? [] : []);
      if (next.status === "ready" || next.status === "no-model") renderMessages(next.messages);
      if (next.status === "ready") {
        status.textContent = next.question ? "Agent 等待你的回复" : next.busy ? "Agent 正在回复" : next.model;
        if (next.openingPrompt && !next.busy) { void sendMessage(next.openingPrompt, true); return; }
        if (next.busy) polling = setTimeout(() => { if (selected === id && mode === "chat" && !sending) void loadChat(); }, 1_250);
      } else {
        status.textContent = {
          "no-model": "使用 /login 配置模型",
          missing: "请先构建 WorldAgent",
          offline: "Pi 尚未连接",
          terminal: "Pi 终端会话已打开",
        }[next.status];
      }
    } catch {
      if (request === chatLoad && selected === id && mode === "chat" && !sending) status.textContent = "聊天连接失败。";
    } finally {
      controls();
    }
  }

  function showMode(next: "chat" | "terminal"): void {
    mode = next;
    chatPane.hidden = mode !== "chat";
    terminalPane.hidden = mode !== "terminal";
    controls();
  }

  /** 切换同一世界的聊天与终端视图，返回聊天前等服务端关闭伪终端。 */
  async function switchMode(command?: string): Promise<void> {
    if (!selected || sending || switching) return;
    switching = true;
    controls();
    try {
      if (mode === "chat") {
        clearTimeout(polling);
        if (document.pointerLockElement) document.exitPointerLock();
        terminal ??= (await import("./agent-terminal.ts")).createAgentTerminal(preview);
        showMode("terminal");
        terminal.open(selected, command);
      } else {
        const response = await fetch(`${api}/${selected}/chat/open`, { method: "POST" });
        if (!response.ok) {
          const { error } = await response.json() as { error: string };
          throw new Error(error);
        }
        terminal?.detach();
        showMode("chat");
        void loadChat();
        input.focus();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Pi 视图切换失败。";
      if (mode === "terminal") terminal?.showError(message);
      else feedback.textContent = message;
    } finally {
      switching = false;
      controls();
    }
  }

  function selectWorld(id: string): void {
    clearTimeout(polling);
    showQuestion();
    showSteering([]);
    if (selected) {
      drafts.set(selected, input.value);
      input.value = drafts.get(id) ?? "";
    }
    terminal?.detach();
    state = undefined;
    showMode("chat");
    if (selected !== id) chatRef.clear();
    selected = id;
    feedback.textContent = "";
    renderMessages([]);
    worldPath.textContent = [library, id].join(library.includes("\\") ? "\\" : "/");
    const url = new URL(location.href);
    url.searchParams.set("world", id);
    history.replaceState(null, "", url);
    const params=new URLSearchParams(location.search), revision=params.get("revision");
    const pinned=params.get("world")===id && revision!==null && /^\d+$/.test(revision) ? Number(revision) : undefined;
    void preview?.selectWorld(id,pinned);
    void loadChat();
  }

  function openCreate() {
    if (document.pointerLockElement) document.exitPointerLock();
    createStatus.textContent = "";
    dialog.showModal();
  }
  createButton.addEventListener("click", openCreate);
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (creating) event.preventDefault(); });
  async function create(descriptionText: string) {
    if (creating || !descriptionText.trim()) return;
    creating = true;
    description.disabled = cancel.disabled = submit.disabled = true;
    createStatus.textContent = "";
    controls();
    try {
      const reference = await createRef.prepare(api);
      createStatus.textContent = "正在配置工作区并生成世界说明，完成后将打开聊天。";
      const response = await fetch(api, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: descriptionText.trim(), reference: reference?.job }) });
      const result = await response.json();
      if (!response.ok) throw Error(result.error || "创建世界失败。");
      worlds.add(new Option(result.id, result.id));
      worlds.value = result.id;
      worldPicker.hidden = false;
      dialog.close();
      description.value = "";
      createRef.clear();
      if (document.body.classList.contains("drawer-closed")) document.querySelector<HTMLButtonElement>("#drawer-toggle")!.click();
      selectWorld(result.id);
    } catch (error) {
      createStatus.textContent = error instanceof Error ? error.message : "创建世界失败。";
    } finally {
      creating = false;
      description.disabled = cancel.disabled = submit.disabled = false;
      controls();
    }
  }
  createForm.addEventListener("submit", event => {
    event.preventDefault();
    if (!description.value.trim() && !createRef.file) { description.focus(); return; }
    void create(description.value.trim() || "根据参考资料还原可编辑、可漫游的场景。");
  });
  function postMessage(id: string, action: "reply" | "opening" | "steer", message: string, reference?: Attachment, observation = preview?.observation()): Promise<Response> {
    return fetch(`${api}/${id}/chat/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: action === "opening" ? "开始创建世界" : message,
        reference: reference && { job: reference.job, scope: reference.scope },
        observation,
      }),
    });
  }

  function restoreDraft(messages: string[]): void {
    if (messages.length) input.value = [...messages, input.value].filter(Boolean).join("\n\n");
  }

  async function sendMessage(message: string, opening = false) {
    if (!opening && message.startsWith("/") && !message.includes("\n")) {
      if (chatRef.file) {
        feedback.textContent = "请描述参考资料的用途，或先移除资料再运行命令。";
        return;
      }
      input.value = "";
      feedback.textContent = "";
      void switchMode(message);
      return;
    }
    if (state?.status === "no-model") {
      if (input.value.trim() !== message) restoreDraft([message]);
      feedback.textContent = "先用 /login 配置模型。这里会保留你的草稿。";
      return;
    }
    if (state?.status === "terminal") {
      if (input.value.trim() !== message) restoreDraft([message]);
      feedback.textContent = "请打开 Pi 终端，然后点「返回聊天」。";
      return;
    }
    const id = selected;
    const observation = preview?.observation();
    let reference: Attachment | undefined;
    if (!opening && chatRef.file) {
      preparing = true;
      feedback.textContent = "";
      clearTimeout(polling);
      chatLoad++;
      controls();
      try {
        reference = await chatRef.prepare(api + "/" + id);
        if (id !== selected) return;
      } catch (error) {
        feedback.textContent = error instanceof Error ? error.message : "参考资料处理失败。";
        return;
      } finally {
        preparing = false;
        controls();
      }
    }
    sending = true;
    const finished = Promise.withResolvers<void>();
    streamDone = finished.promise;
    feedback.textContent = "Agent 正在处理…";
    controls();
    let accepted = opening;
    if (opening) { append({role:"user", text:message}); log.scrollTop = log.scrollHeight; }
    let interrupted = false;
    let started = false;
    // 用工具调用 ID 将开始和结束事件更新到同一条记录。
    const tools = new Map<string, ReturnType<typeof appendTool>>();
    try {
      const response = await postMessage(id, opening ? "opening" : "reply", message, reference, observation);
      if (!response.ok || !response.body) {
        const { error } = await response.json() as { error?: string };
        throw new Error(error || "暂时无法发送消息。");
      }
      let reply: HTMLParagraphElement | undefined;
      let initialUser = true;
      let ended = false;
      let fault = "";
      for await (const record of events(response.body)) {
        const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
        if (!accepted && record.type !== "error") {
          accepted = true;
          if (reference) chatRef.clear();
          append({ role: "user", text: reference ? message + "\n\n" + reference.label : message });
          if (input.value.trim() === message) input.value = "";
        }
        if (!started && record.type !== "error" && record.type !== "done") {
          started = streamStarted = true;
          controls();
        }
        switch (record.type) {
          case "user":
            if (!initialUser && record.text) append({ role: "user", text: record.text });
            initialUser = false;
            break;
          case "steering":
            showSteering(record.messages);
            break;
          case "delta":
            reply ??= append({ role: "assistant", text: "" });
            reply.append(record.text);
            feedback.textContent = "";
            break;
          case "message":
            if (record.text || reply) {
              reply ??= append({ role: "assistant", text: "" });
              reply.textContent = record.text;
              reply = undefined;
            }
            break;
          case "tool": {
            const { tool } = record;
            const card = tools.get(tool.id);
            if (card) card.update(tool);
            else tools.set(tool.id, appendTool(tool));
            feedback.textContent = "";
            break;
          }
          case "question":
            showQuestion(record.question);
            feedback.textContent = "";
            break;
          case "question-result":
            showQuestion();
            for (const message of record.messages) append(message);
            feedback.textContent = "Agent 正在处理…";
            break;
          case "done":
            ended = true;
            feedback.textContent = record.aborted ? "已停止回复。" : fault;
            break;
          case "error":
            fault = record.message;
            feedback.textContent = fault;
            break;
        }
        if (follow) log.scrollTop = log.scrollHeight;
      }
      if (!ended && !fault) throw new Error("回复流中断。");
      interrupted = !ended;
    } catch (error) {
      interrupted = true;
      feedback.textContent = error instanceof Error ? error.message : "发送失败。";
    } finally {
      for (const card of tools.values()) card.interrupt();
      sending = false;
      streamStarted = false;
      streamDone = undefined;
      finished.resolve();
      if (interrupted && (!accepted || (opening && !started)) && input.value.trim() !== message)
        restoreDraft([message]);
      if (interrupted && (!opening || started)) void loadChat();
      else showQuestion();
      controls();
    }
  }

  async function sendSteering(message: string): Promise<void> {
    const id = selected;
    const beforeStop = stopRequests;
    if (message.startsWith("/") && !message.includes("\n")) {
      feedback.textContent = "本轮回复结束后，可以在 Pi 终端运行命令。";
      return;
    }
    submittingSteering = true;
    input.value = "";
    controls();
    let retryAsPrompt = false;
    try {
      const response = await postMessage(id, "steer", message);
      const result = await response.json() as { disposition?: string; error?: string };
      if (response.ok) {
        if (result.disposition === "handled") feedback.textContent = "Pi 已处理追加指令。";
      } else {
        if (response.status !== 409 || result.disposition !== "idle")
          throw Error(result.error || "未能提交追加指令。");
        await streamDone;
        if (stopping || stopRequests !== beforeStop || question) throw Error(result.error || "当前回复已结束。");
        retryAsPrompt = true;
      }
    } catch (error) {
      restoreDraft([message]);
      feedback.textContent = error instanceof Error ? error.message : "未能提交追加指令。";
    } finally {
      submittingSteering = false;
      controls();
    }
    if (retryAsPrompt) void sendMessage(message);
    else if (!sending) void loadChat();
  }

  async function submitAnswer(current: ChatQuestion) {
    const world = selected;
    const value = questionAnswer();
    answering = true;
    feedback.textContent = "";
    controls();
    try {
      const response = await fetch(`${api}/${world}/chat/answer`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: current.id, answer: value }),
      });
      if (!response.ok) {
        const { error } = await response.json() as { error?: string };
        throw new Error(error || "未能提交回答。");
      }
    } catch (error) {
      if (selected === world && question?.id === current.id) {
        feedback.textContent = error instanceof Error ? error.message : "未能提交回答。";
        answering = false;
        controls();
      }
    } finally {
      if (selected === world && mode === "chat" && !sending) void loadChat();
    }
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    if (send.disabled) return;
    if (question) void submitAnswer(question);
    else if (busy()) void sendSteering(input.value.trim());
    else void sendMessage(input.value.trim());
  });

  stop.addEventListener("click", async () => {
    stopRequests++;
    stopping = true;
    feedback.textContent = "正在停止…";
    controls();
    try {
      const response = await fetch(`${api}/${selected}/chat/stop`, { method: "POST" });
      if (!response.ok) throw new Error();
      const { drafts } = await response.json() as { drafts: string[] };
      restoreDraft(drafts);
      feedback.textContent = "已停止回复。";
    } catch {
      feedback.textContent = "未能停止回复。";
    } finally {
      stopping = false;
      if (!sending) void loadChat();
      controls();
    }
  });
  for (const field of [input, answer]) {
    field.addEventListener("input", controls);
    field.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || send.disabled) return;
      event.preventDefault();
      form.requestSubmit();
    });
  }
  choices.addEventListener("change", controls);
  choices.addEventListener("keydown", event => {
    if (event.key !== "Enter" || send.disabled) return;
    event.preventDefault();
    form.requestSubmit();
  });
  settings.addEventListener("click", () => {
    rootPath.value = library;
    rootError.textContent = "";
    rootDialog.showModal();
  });
  document.querySelector("#root-cancel")!.addEventListener("click", () => rootDialog.close());
  async function updateLibrary(url: string, method: string, next?: string) {
    const response = await fetch(url, {method, headers:{"Content-Type":"application/json"}, body:JSON.stringify({root:library, next})});
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "更新世界目录失败。");
    const locationUrl = new URL(location.href);
    locationUrl.searchParams.delete("world");
    location.replace(locationUrl);
  }
  document.querySelector("#root-form")!.addEventListener("submit", async event => {
    event.preventDefault();
    try { await updateLibrary(api + "/settings/root", "PUT", rootPath.value.trim()); }
    catch (error) { rootError.textContent = String(error); }
  });
  remove.addEventListener("click", async () => {
    if (!selected || !confirm("永久删除世界「" + selected + "」及其文件和聊天记录？\n" + worldPath.textContent)) return;
    remove.disabled = true;
    try { await updateLibrary(api + "/" + selected, "DELETE"); }
    catch (error) { feedback.textContent = String(error); controls(); }
  });
  worlds.addEventListener("change", () => selectWorld(worlds.value));
  login.addEventListener("click", () => void switchMode("/login"));
  toggle.addEventListener("click", () => void switchMode());
  document.addEventListener("keydown", (event) => {
    if (event.code !== "Backquote" || !event.ctrlKey || event.isComposing || toggle.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    void switchMode();
  }, { capture: true });

  void (async () => {
    controls();
    try {
      const config = await fetch(api + "/settings/root");
      if (config.ok) library = (await config.json()).root;
      controls();
      const response = await fetch(api);
      if (!response.ok || !response.headers.get("Content-Type")?.includes("application/json")) {
        throw new Error("请通过 npm run dev 打开本机预览。");
      }
      const ids = await response.json() as string[];
      if (!ids.length) throw new Error("未找到世界工作区。");
      worlds.replaceChildren(...ids.map((id) => new Option(id, id)));
      const requested = new URLSearchParams(location.search).get("world");
      worlds.value = requested && ids.includes(requested) ? requested : ids[0];
      worldPicker.hidden = false;
      selectWorld(worlds.value);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "无法打开世界。";
      void preview?.selectWorld();
    }
  })();
}
