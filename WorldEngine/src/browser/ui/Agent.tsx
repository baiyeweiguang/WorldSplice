import {ModelCard} from "./ModelCard.tsx";
import { MemoryStatus } from "./MemoryStatus.tsx";
import { MessageSquare, Bot, SquareTerminal, ArrowUp } from "lucide-react";
import { Attachment, ChatLog } from "./Chat.tsx";
export function Agent() {
  return (
    <section id="agent-panel" aria-labelledby="agent-title" hidden>
      <div className="agent-header">
        <div className="section-id">
          <div className="tile">
            <MessageSquare />
          </div>
          <div>
            <h2 id="agent-title">World Agent</h2>
          </div>
        </div>
        <div className="agent-actions">
          <button id="agent-login" type="button" hidden>
            登录
          </button>
          <button
            id="agent-toggle"
            type="button"
            aria-controls="terminal-pane"
            aria-expanded="false"
            title="Ctrl+` 切换聊天和 Pi 终端"
          >
            <SquareTerminal />
            <span>Pi 终端</span>
          </button>
        </div>
      </div>

      <div id="chat-pane">
        <ChatLog />
        <MemoryStatus />
        <form id="agent-form">
          <section id="agent-question" aria-labelledby="agent-question-title" hidden>
            <h3 id="agent-question-title">Agent 等待你的回复</h3>
            <p id="agent-question-text"></p>
            <fieldset
              id="agent-question-options"
              aria-labelledby="agent-question-text"
              hidden
            ></fieldset>
          </section>
          <p id="agent-feedback" role="status"></p>
          <ul id="agent-steering" aria-label="等待送达的追加指令" aria-live="polite" hidden></ul>
          <div className="composer">
            <textarea
              id="agent-input"
              rows={2}
              aria-label="给 World Agent 发消息"
              placeholder="描述你想改变的世界…"
              required
            ></textarea>
            <textarea
              id="agent-answer"
              rows={2}
              aria-label="回答 Agent 的问题"
              aria-describedby="agent-question-text"
              placeholder="输入回答，可补充自己的要求"
              hidden
              disabled
              required
            ></textarea>
            <div className="composer-bottom">
              <Attachment id="chat-reference" />
              <div className="composer-actions">
                <button id="agent-stop" type="button" hidden>
                  停止
                </button>
                <button id="agent-send" type="submit" disabled>
                  <ArrowUp />
                  <span>发送</span>
                </button>
              </div>
            </div>
          </div>
        </form>
      </div>
      <div id="terminal-pane" hidden>
        <div className="terminal-header">
          <p id="terminal-status" role="status"></p>
          <div className="agent-actions">
            <button id="agent-reconnect" type="button" hidden>
              重新连接
            </button>
            <button id="agent-expand" type="button" aria-controls="agent-terminal" aria-pressed="false">
              展开终端
            </button>
          </div>
        </div>
        <div id="agent-terminal" aria-label="Pi Agent 交互终端"></div>
        <p className="agent-help">
          <code>/login</code> 登录 · <code>/model</code> 选模型 · <code>/hotkeys</code> 查看快捷键
        </p>
      </div>
      <div className="model-line">
        <Bot />
        <p id="agent-status" role="status">
          正在连接 Pi Agent…
        </p>
        <ModelCard />
      </div>
    </section>
  );
}
