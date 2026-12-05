import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import serialization from "@xterm/addon-serialize";
import headless from "@xterm/headless";
import { spawn } from "node-pty";
import { WebSocket } from "ws";
import type { TerminalEvent, TerminalSize } from "../browser/protocol.ts";
import { piLaunch } from "./pi-launch.ts";
import { watchWorld } from "./watch-world.ts";

const maxQueuedOutput = 2 * 1024 * 1024;

/** 在伪终端运行 Pi，并维护可供浏览器重连时恢复的屏幕。 */
export function createPiTerminal(
  project: string,
  workspace: string,
  env: Record<string, string>,
  size: TerminalSize,
  initialSocket: WebSocket,
  onExit: () => void,
) {
  const launch = piLaunch(project, workspace, env);
  if (!existsSync(launch.cliPath)) throw new Error("未找到 Pi Agent 的构建产物，请先构建 WorldAgent。");
  // 服务端持续解析终端输出，切换标签页时可重放屏幕和光标位置。
  const screen = new headless.Terminal({ ...size, allowProposedApi: true, scrollback: 2_000 });
  const serialize = new serialization.SerializeAddon();
  screen.loadAddon(serialize);

  let pty;
  try {
    pty = spawn(process.execPath, [launch.cliPath, ...launch.args], {
      ...size,
      name: "xterm-256color",
      cwd: workspace,
      useConptyDll: process.platform === "win32",
      env: {
        ...process.env, ...launch.env,
        TERM_PROGRAM: "xterm.js",
        COLORTERM: "truecolor",
        PI_HYPERLINKS: "1",
        PI_IMAGE_PROTOCOL: "iterm2",
        PI_PROGRAM_STATUS: "1",
      },
    });
  } catch (error) {
    screen.dispose();
    console.error("Pi Agent 终端启动失败", error);
    throw new Error("Pi Agent 终端未能启动，详情见预览服务终端。");
  }

  let socket: WebSocket | undefined = initialSocket;
  // 只有当前浏览器完成接入后，才转发实时输出及键盘输入。
  let attached = true;
  let closed = false;
  let closing = false;
  let program: { busy: boolean } | undefined;
  const exited = Promise.withResolvers<void>();
  // 从 Pi 的 OSC 状态事件识别忙闲，供聊天和终端间的切换判断。
  screen.parser.registerOscHandler(7501, (data) => {
    const state = /^state=(idle|working|blocked|done|error)(:|$)/.exec(data)?.[1];
    if (state) {
      program = { busy: state === "working" || state === "blocked" };
      if (attached) send({ type: "program", ...program });
    }
    return true;
  });
  const output = pty.onData((data) => {
    screen.write(data);
    if (attached) send(Buffer.from(data));
  });
  const exit = pty.onExit(({ exitCode }) => {
    send({ type: "exit", code: exitCode });
    dispose();
    onExit();
    exited.resolve();
  });
  const stopWatching = watchWorld(workspace, () => {
    if (attached) send({ type: "world-changed" });
  }, error => console.error("世界修订监听失败", error));

  function send(data: TerminalEvent | Buffer): void {
    if (socket?.readyState !== WebSocket.OPEN) return;
    // 终止来不及接收的连接，释放积压并允许客户端重新连接。
    if (socket.bufferedAmount > maxQueuedOutput) {
      socket.terminate();
      return;
    }
    socket.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }

  function dispose(): void {
    if (closed) return;
    closed = true;
    output.dispose();
    exit.dispose();
    stopWatching();
    socket?.close();
    socket = undefined;
    screen.dispose();
  }

  send({ type: "ready" });

  return {
    get busy() { return program?.busy ?? false; },
    attach(next: WebSocket) {
      send({ type: "error", message: "此世界的 Pi 已在另一个标签页打开。" });
      socket?.close();
      socket = next;
      attached = false;
      // Wait for pending ANSI output before taking a snapshot of the screen and cursor.
      screen.write("", () => {
        if (socket !== next || socket.readyState !== WebSocket.OPEN) return;
        send({ type: "screen", cols: screen.cols, rows: screen.rows });
        send(Buffer.from(serialize.serialize()));
        send({ type: "ready" });
        if (program) send({ type: "program", ...program });
        attached = true;
      });
    },
    detach(client: WebSocket) {
      if (socket === client) socket = undefined;
    },
    write(client: WebSocket, data: string) {
      if (socket === client && attached) pty.write(data);
    },
    resize(client: WebSocket, { cols, rows }: TerminalSize) {
      if (socket !== client || !attached || (cols === screen.cols && rows === screen.rows)) return;
      screen.resize(cols, rows);
      pty.resize(cols, rows);
    },
    async close() {
      if (!closed && !closing) {
        closing = true;
        pty.kill();
      }
      await Promise.race([
        exited.promise,
        delay(3_000, undefined, { ref: false }).then(() => { throw new Error("Pi 终端退出超时"); }),
      ]);
    },
  };
}
