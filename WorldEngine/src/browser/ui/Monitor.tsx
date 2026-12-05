import { Masthead, Heading } from "./Shell.tsx";
import { ArrowLeft, Layers3 } from "lucide-react";
export function Monitor() {
  return (
    <>
      <Masthead />
      <main className="gbuffer-page">
        <Heading name="MONITOR" title="渲染Proxy通道" subtitle="实时检查世界输出的渲染通道。">
          <a className="button-link" href="./">
            <ArrowLeft />
            返回世界
          </a>
        </Heading>
        <form id="gbuffer-subscribe" className="gbuffer-subscribe">
          <label htmlFor="gbuffer-world">世界</label>
          <select id="gbuffer-world" disabled>
            <option value="">加载中…</option>
          </select>
          <button id="gbuffer-connect" type="submit" disabled>
            连接
          </button>
          <output id="gbuffer-status">未连接</output>
        </form>
        <p className="gbuffer-help">在世界页开启「渲染Proxy推流」，然后进入游戏或播放物理。</p>
        <p id="gbuffer-frame" hidden></p>
        <section id="gbuffer-planes" className="gbuffer-grid" aria-label="渲染Proxy通道"></section>
        <section className="monitor-empty">
          <Layers3 />
          <h2>等待通道画面</h2>
          <p>选择世界并连接，采集到的画面会显示在这里。</p>
        </section>
      </main>
    </>
  );
}
