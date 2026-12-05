import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { worldSocketUrl, type TerminalEvent, type TerminalInput } from "./protocol.ts";
import type { Preview } from "./preview.ts";

function openLink(_event: MouseEvent, uri: string): void {
  const url = URL.parse(uri);
  if (url && (url.protocol === "https:" || url.protocol === "http:")) {
    window.open(url.href, "_blank", "noopener,noreferrer");
  }
}

/** 用 xterm.js 显示 Pi 的伪终端，并转发键盘输入和终端尺寸。 */
export function createAgentTerminal(preview?: Preview) {
  const panel = document.querySelector<HTMLElement>("#agent-panel")!;
  const host = document.querySelector<HTMLDivElement>("#agent-terminal")!;
  const status = document.querySelector<HTMLParagraphElement>("#terminal-status")!;
  const retry = document.querySelector<HTMLButtonElement>("#agent-reconnect")!;
  const expand = document.querySelector<HTMLButtonElement>("#agent-expand")!;
  let selected = "";
  let terminal: Terminal | undefined;
  let connection: WebSocket | undefined;
  let fit: FitAddon | undefined;

  new ResizeObserver(() => fit?.fit()).observe(host);
  host.addEventListener("click", () => {
    if (!terminal?.hasSelection()) terminal?.focus();
  });

  /** 连接指定世界的终端，等屏幕恢复完成后才开放输入。 */
  function open(id: string, command?: string): Promise<void> {
    detach();
    selected = id;
    const view = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      disableStdin: true,
      fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace',
      fontSize: 14,
      lineHeight: 1.18,
      scrollback: 2_000,
      theme: { background: "#131c28", foreground: "#e6edf4", cursor: "#b8f0d2" },
      linkHandler: { activate: openLink },
    });
    const layout = new FitAddon();
    view.loadAddon(layout);
    view.loadAddon(new ImageAddon());
    view.loadAddon(new WebLinksAddon(openLink));
    view.open(host);
    view.textarea?.setAttribute("aria-label", "Pi Agent 终端输入");
    layout.fit();
    terminal = view;
    fit = layout;

    const socket = new WebSocket(worldSocketUrl(import.meta.env.BASE_URL, id, "terminal"));
    socket.binaryType = "arraybuffer";
    connection = socket;
    // Allow returning to chat when Pi reports program status. Older CLIs may omit it.
    const started = Promise.withResolvers<void>();
    const timer = setTimeout(started.resolve, 8_000);
    socket.addEventListener("close", () => started.resolve(), { once: true });
    let attached = false;
    let program: "idle" | "busy" | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    let closeMessage = "终端连接已断开。";
    status.textContent = "正在连接 Pi Agent 终端…";
    retry.hidden = true;
    retry.textContent = "重新连接";

    function send(input: TerminalInput): void {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(input));
    }

    function submitCommand(): void {
      if (!command || !attached || connection !== socket || program === "busy") return;
      view.paste(command);
      command = undefined;
      // Pi's editor handles the pasted line and the Return key as separate input events.
      setTimeout(() => {
        if (connection === socket) send({ type: "input", data: "\r" });
      }, 80);
    }

    socket.addEventListener("open", () => send({ type: "resize", cols: view.cols, rows: view.rows }));
    socket.addEventListener("message", ({ data }) => {
      if (connection !== socket) return;
      if (data instanceof ArrayBuffer) {
        view.write(new Uint8Array(data));
        if (command && !program) {
          clearTimeout(fallback);
          fallback = setTimeout(submitCommand, 650);
        }
        return;
      }
      const event = JSON.parse(data) as TerminalEvent;
      switch (event.type) {
        case "screen":
          view.resize(event.cols, event.rows);
          break;
        case "ready":
          // Apply any restored screen before fitting and forwarding more keystrokes.
          view.write("", () => {
            if (connection !== socket || socket.readyState !== WebSocket.OPEN) return;
            attached = true;
            view.options.disableStdin = false;
            layout.fit();
            status.textContent = "Pi 终端已连接";
            view.focus();
            if (program === "idle") submitCommand();
            void preview?.refreshWorld(id);
          });
          break;
        case "program":
          started.resolve();
          program = event.busy ? "busy" : "idle";
          if (program === "idle") submitCommand();
          break;
        case "world-changed":
          void preview?.refreshWorld(id);
          break;
        case "exit":
          closeMessage = event.code === 0 ? "Pi 已退出。" : `Pi 已退出（${event.code}）。`;
          retry.textContent = "启动 Pi";
          break;
        case "error":
          closeMessage = event.message;
          break;
      }
    });
    socket.addEventListener("close", () => {
      clearTimeout(fallback);
      if (connection !== socket) return;
      attached = false;
      view.options.disableStdin = true;
      status.textContent = closeMessage;
      retry.hidden = false;
    });

    view.onData((data) => {
      if (attached) send({ type: "input", data });
    });
    view.onResize(({ cols, rows }) => {
      if (attached) send({ type: "resize", cols, rows });
    });
    view.attachCustomKeyEventHandler((event) => {
      if (!attached || event.isComposing || event.key !== "Enter" || (!event.shiftKey && !event.altKey && !event.ctrlKey)) return true;
      if (event.type === "keydown") {
        // Report modified Enter using the extended key sequence understood by Pi.
        const modifiers = 1 + Number(event.shiftKey) + 2 * Number(event.altKey) + 4 * Number(event.ctrlKey);
        send({ type: "input", data: `\u001b[13;${modifiers}u` });
      }
      event.preventDefault();
      return false;
    });
    return started.promise.finally(() => clearTimeout(timer));
  }

  function detach(): void {
    const socket = connection;
    connection = undefined;
    socket?.close();
    terminal?.dispose();
    terminal = undefined;
    fit = undefined;
    panel.parentElement!.classList.remove("terminal-expanded");
    expand.setAttribute("aria-pressed", "false");
    expand.textContent = "展开终端";
  }

  expand.addEventListener("click", () => {
    const expanded = panel.parentElement!.classList.toggle("terminal-expanded");
    expand.setAttribute("aria-pressed", String(expanded));
    expand.textContent = expanded ? "恢复布局" : "展开终端";
    terminal?.focus();
  });
  retry.addEventListener("click", () => { if (selected) open(selected); });
  window.addEventListener("pagehide", detach);
  return { open, detach, showError(message: string) { status.textContent = message; } };
}
