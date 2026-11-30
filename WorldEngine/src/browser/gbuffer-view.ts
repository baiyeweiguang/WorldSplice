import "./style.css";
import "./gbuffer-view.css";
import { depthPreviewShade, PLANES } from "../gbuffer.ts";
import {channelComponents,type Channel} from "../capture-channels.ts";
import { decodeLiveFrame, LIVE_SIZE } from "../live-gbuffer.ts";
import { WORLD_API, worldSocketUrl } from "./protocol.ts";

const form = document.querySelector<HTMLFormElement>("#gbuffer-subscribe")!;
const worlds = document.querySelector<HTMLSelectElement>("#gbuffer-world")!;
const toggle = document.querySelector<HTMLButtonElement>("#gbuffer-connect")!;
const status = document.querySelector<HTMLOutputElement>("#gbuffer-status")!;
const frameInfo = document.querySelector<HTMLParagraphElement>("#gbuffer-frame")!;
const grid = document.querySelector<HTMLElement>("#gbuffer-planes")!;

const titles = {
  motion:"运动矢量 / Motion（方向着色，亮度表示幅度，无效为灰）",
  rgb:"场景 RGB",semantic:"分组编号 / Semantic",whiteModel:"白模 / White model",
  albedo: "基色 / Albedo",
  depth: "线性深度 / Depth",
  metallic: "金属度 / Metallic",
  normal: "世界法线 / Normal",
  roughness: "粗糙度 / Roughness",
};
let { width, height } = LIVE_SIZE;
let planeBytes = width * height * 3;
function createPlane(plane:Channel,offset:number,components:number) {
  const figure = document.createElement("figure");
  const caption = document.createElement("figcaption");
  caption.textContent = titles[plane];
  if (plane === "depth") {
    const legend = document.createElement("small");
    legend.textContent = "近亮 · 远暗";
    caption.append(legend);
  }
  const canvas = document.createElement("canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", titles[plane]);
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false })!;
  figure.append(caption, canvas);
  grid.append(figure);
  return {context,image:context.createImageData(width,height),offset,components,name:plane};
}
let planes=PLANES.map((name,i)=>createPlane(name,i*planeBytes,3));
let layoutKey="";

let socket: WebSocket | undefined;
let pending: unknown;
let redraw: number | undefined;
let stale: number | undefined;

function showStatus(message: string, live = false) {
  if (status.value === message) return;
  status.value = message;
  status.dataset.live = String(live);
}

function clearFrame() {
  for (const { context } of planes) context.clearRect(0, 0, width, height);
  frameInfo.hidden = true;
}

function drawLatest() {
  redraw = undefined;
  const packet = pending;
  pending = undefined;
  clearTimeout(stale);
  try {
    if (!(packet instanceof ArrayBuffer)) throw new Error("Expected a binary G-Buffer packet");
    const { header, pixels } = decodeLiveFrame(new Uint8Array(packet));
    const layout=header.channels??PLANES.map((name,i)=>({name,offset:i*header.width*header.height*3}));
    const nextKey=header.format+layout.map(c=>c.name).join(",");
    if(width!==header.width || height!==header.height || nextKey!==layoutKey){
      width=header.width;height=header.height;planeBytes=width*height*3;
      layoutKey=nextKey;grid.replaceChildren();
      planes=layout.map(c=>createPlane(c.name,c.offset,header.channels?channelComponents[c.name]:3));
    }
    for (const { context, image, offset, name, components } of planes) {
      const rgba = image.data;
      const values=new DataView(pixels.buffer,pixels.byteOffset,pixels.byteLength);
      for (let source = offset, target = 0; target < rgba.length; source += components, target += 4) {
        const r = pixels[source], g = pixels[source + 1], b = pixels[source + 2];
        if (name==="depth") rgba[target] = rgba[target + 1] = rgba[target + 2] = depthPreviewShade(r, g, b);
        else if(name==="motion"){
          const x=values.getFloat32(source,true),y=values.getFloat32(source+4,true);
          const angle=Math.atan2(y,x),strength=Math.min(1,Math.hypot(x,y)/12);
          for(let c=0;c<3;c++)rgba[target+c]=Number.isFinite(strength)?
            Math.round(255*strength*(.5+.5*Math.cos(angle-c*2*Math.PI/3))):90;
        }else if(name==="semantic"){
          const id=r*256+g,color=Math.imul(id,0x9e3779);
          rgba[target]=color>>16&255;rgba[target+1]=color>>8&255;rgba[target+2]=color&255;
        }else if(components===1)rgba[target]=rgba[target+1]=rgba[target+2]=r;
        else {
          rgba[target] = r;
          rgba[target + 1] = g;
          rgba[target + 2] = b;
        }
        rgba[target + 3] = 255;
      }
      context.putImageData(image, 0, 0);
    }
    frameInfo.textContent = `Frame ${header.frame} · Tick ${header.tick} · 修订 ${header.worldRevision} · ${header.width} × ${header.height}`;
    frameInfo.hidden = false;
    showStatus("接收中", true);
    stale = window.setTimeout(() => showStatus("等待新帧 · 保留上一帧"), 2000);
  } catch {
    showStatus("收到无效的 G-Buffer 帧");
  }
}

function disconnect(message: string) {
  const peer = socket;
  socket = undefined;
  peer?.close();
  if (redraw !== undefined) cancelAnimationFrame(redraw);
  redraw = undefined;
  pending = undefined;
  clearTimeout(stale);
  worlds.disabled = !worlds.value;
  toggle.textContent = "连接";
  showStatus(message);
}

form.addEventListener("submit", event => {
  event.preventDefault();
  if (socket) {
    disconnect("已断开");
    return;
  }
  if (!worlds.value) return;
  clearFrame();
  const peer = new WebSocket(worldSocketUrl(import.meta.env.BASE_URL, worlds.value, "gbuffer"));
  socket = peer;
  worlds.disabled = true;
  toggle.textContent = "断开";
  showStatus("连接中…");
  peer.binaryType = "arraybuffer";
  peer.onopen = () => {
    if (socket === peer) showStatus("等待首帧");
  };
  peer.onmessage = event => {
    if (socket !== peer) return;
    // Baseline and latest frames can arrive together. Paint only the newest packet per refresh.
    pending = event.data;
    redraw ??= requestAnimationFrame(drawLatest);
  };
  peer.onclose = () => {
    if (socket === peer) disconnect("连接已关闭 · 可重新连接");
  };
});

worlds.addEventListener("change", () => {
  clearFrame();
  showStatus("未连接");
});
window.addEventListener("pagehide", () => disconnect("未连接"));

async function loadWorlds() {
  try {
    const response = await fetch(import.meta.env.BASE_URL + WORLD_API);
    if (!response.ok) throw new Error("Could not load worlds");
    const ids: unknown = await response.json();
    if (!Array.isArray(ids) || !ids.every(id => typeof id === "string")) throw new Error("Invalid world list");
    if (!ids.length) {
      worlds.replaceChildren(new Option("没有可用世界", ""));
      return;
    }
    worlds.replaceChildren(...ids.map(id => new Option(id, id)));
    const requested = new URLSearchParams(location.search).get("world");
    if (requested && ids.includes(requested)) worlds.value = requested;
    worlds.disabled = false;
    toggle.disabled = false;
  } catch {
    worlds.replaceChildren(new Option("无法读取世界列表", ""));
    showStatus("请通过 WorldSplice 预览服务打开此页");
  }
}

void loadWorlds();
