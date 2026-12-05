import {
  Scan,
  Gamepad2,
  Play,
  StepForward,
  RotateCcw,
  Download,
  FolderOpen,
  Layers3,
  ArrowUpRight,
  Copy,
} from "lucide-react";
export function ScenePreview() {
  return (
    <section className="scene card">
      <div className="panel-heading">
        <div className="section-id">
          <div className="tile">
            <Scan />
          </div>
          <div>
            <h2>场景预览</h2>
          </div>
        </div>
        <p id="world-info" aria-live="polite">
          正在加载世界…
        </p>
      </div>
      <section className="viewport" aria-label="3D 世界">
        <canvas
          id="world-view"
          tabIndex={0}
          aria-label="白模场景。进入游戏后用 WASD 移动，鼠标查看"
        ></canvas>
        <output id="clock" aria-label="物理步数">
          Tick 0
        </output>
        <div id="game-hud"></div>
        <span id="reticle" aria-hidden="true" hidden></span>
        <p id="game-help" hidden></p>
      </section>
      <div className="controls" aria-label="场景控制">
        <button
          id="enter-game"
          type="button"
          aria-pressed="false"
          title="游戏锁定鼠标后，按 ~ 键释放（无需 Shift）"
          disabled
        >
          <Gamepad2 />
          <span>进入游戏</span>
        </button>
        <b className="sep" />
        <button id="play" type="button" disabled>
          <Play />
          <span>播放物理</span>
        </button>
        <button id="step" title="单步" type="button" disabled>
          <StepForward />
          <span className="sr-only">单步</span>
        </button>
        <button id="reset" title="重置" type="button" disabled>
          <RotateCcw />
          <span className="sr-only">重置</span>
        </button>
        <b className="spacer" />
        <label className="file" title="打开世界 JSON">
          <FolderOpen />
          <span className="sr-only">打开世界 JSON</span>
          <input id="load" type="file" accept=".json,application/json" />
        </label>
        <button id="save" title="下载快照" type="button" disabled>
          <Download />
          <span className="sr-only">下载快照</span>
        </button>
        <button id="view-agent-world" type="button" hidden>
          返回 Agent 世界
        </button>
      </div>
    </section>
  );
}
export function Channels() {
  return (
    <div className="stream-controls" aria-label="渲染Proxy推流">
      <div className="stream-heading">
        <div className="section-id">
          <div className="tile">
            <Layers3 />
          </div>
          <div>
            <h2>渲染Proxy推流</h2>
          </div>
        </div>
        <label className="stream-toggle" title="渲染Proxy推流">
          <input type="checkbox" id="stream-enabled" aria-label="渲染Proxy推流" defaultChecked />
        </label>
        <output id="stream-status">推流待机</output>
        <div className="stream-actions">
          <a
            id="view-stream"
            className="button-link"
            href="./gbuffer.html"
            target="_blank"
            rel="noopener"
          >
            <ArrowUpRight />
            <span>查看通道</span>
          </a>
          <button id="copy-stream" type="button" disabled>
            <Copy />
            <span>复制 WS 地址</span>
          </button>
        </div>
      </div>
      <div className="capture-settings">
        <label className="capture-preset">
          输入预设
          <select id="channel-profile">
            <option value="alaya">Alaya</option>
            <option value="dlss5-input">DLSS 5 输入</option>
            <option value="proxy">世界 Proxy</option>
            <option value="custom">自定义</option>
            <option value="all">全部通道</option>
          </select>
        </label>
        <div className="capture-channels">
          <div className="channel-caption" id="channel-caption">
            采集通道 <span id="channel-count"></span>
            <output id="channel-save-status" aria-live="polite"></output>
          </div>
          <div id="channel-options" role="group" aria-labelledby="channel-caption"></div>
        </div>
      </div>
      <output id="selection"></output>
    </div>
  );
}
