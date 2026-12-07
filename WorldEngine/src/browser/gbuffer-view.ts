import "./style.css";
import "./gbuffer-view.css";
import { depthPreviewShade } from "../gbuffer.ts";
import {channelComponents,isPixelChannel,usesEntityRegistry,type Channel} from "../capture-channels.ts";
import { decodeLiveFrame, LIVE_SIZE } from "../live-gbuffer.ts";
import { readProxyChannels, type CaptureEntity } from "../proxy-channels.ts";
import { drawProxyPreview } from "./proxy-preview.ts";
import { WORLD_API, worldSocketUrl } from "./protocol.ts";

const form = document.querySelector<HTMLFormElement>("#gbuffer-subscribe")!;
const world = document.querySelector<HTMLOutputElement>("#gbuffer-world")!;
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
function createCanvas(title: string, channel: string, legendText?: string) {
  const figure = document.createElement("figure");
  const caption = document.createElement("figcaption");
  caption.textContent = title;
  if (legendText) {
    const legend = document.createElement("small");
    legend.textContent = legendText;
    caption.append(legend);
  }
  const canvas = document.createElement("canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", title);
  canvas.dataset.channel = channel;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false })!;
  figure.append(caption, canvas);
  grid.append(figure);
  return context;
}
function createPlane(name:Channel,offset:number) {
  const context = createCanvas(titles[name], name, name === "depth" ? "近亮 · 远暗" : undefined);
  return {context,image:context.createImageData(width,height),offset,components:channelComponents[name],name};
}
let planes: ReturnType<typeof createPlane>[] = [];
let proxyPreview: CanvasRenderingContext2D | undefined;
let layoutKey="";

let socket: WebSocket | undefined;
let pending: ReturnType<typeof decodeLiveFrame> | undefined;
let registry: { streamId: string; revision: number; entities: Map<number, CaptureEntity> } | undefined;
let redraw: number | undefined;
let stale: number | undefined;

function showStatus(message: string, live = false) {
  if (status.value === message) return;
  status.value = message;
  status.dataset.live = String(live);
}

function clearFrame() {
  for (const { context } of planes) context.clearRect(0, 0, width, height);
  proxyPreview?.clearRect(0, 0, width, height);
  frameInfo.hidden = true;
}

function drawLatest() {
  redraw = undefined;
  const packet = pending;
  pending = undefined;
  if (!packet) return;
  clearTimeout(stale);
  try {
    const { header, pixels } = packet;
    const layout=header.channels;
    const nextKey=layout.map(c=>c.name).join(",");
    if(width!==header.width || height!==header.height || nextKey!==layoutKey){
      width=header.width;height=header.height;
      layoutKey=nextKey;grid.replaceChildren();
      planes=layout.flatMap(({name,offset})=>isPixelChannel(name)?[createPlane(name,offset)]:[]);
      proxyPreview = layout.some(c => !isPixelChannel(c.name)) ? createCanvas("实体框与骨架", "proxy") : undefined;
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
    let poseInfo = "";
    if (proxyPreview && registry) {
      const { boxes, skeletons } = readProxyChannels(layout, pixels, registry.entities);
      drawProxyPreview(proxyPreview, header, boxes, skeletons, registry.entities);
      poseInfo = ` · ${boxes.length} 个框 · ${skeletons.length} 组骨架`;
    }
    frameInfo.textContent = `Frame ${header.frame} · Tick ${header.tick} · 修订 ${header.worldRevision} · ${header.width} × ${header.height}${poseInfo}`;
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
  registry = undefined;
  clearTimeout(stale);
  toggle.textContent = "连接";
  showStatus(message);
}

form.addEventListener("submit", event => {
  event.preventDefault();
  if (socket) {
    disconnect("已断开");
    return;
  }
  if (!world.value) return;
  clearFrame();
  const peer = new WebSocket(worldSocketUrl(import.meta.env.BASE_URL, world.value, "gbuffer"));
  socket = peer;
  toggle.textContent = "断开";
  showStatus("连接中…");
  peer.binaryType = "arraybuffer";
  peer.onopen = () => {
    if (socket === peer) showStatus("等待首帧");
  };
  peer.onmessage = event => {
    if (socket !== peer) return;
    try {
      if (!(event.data instanceof ArrayBuffer)) throw Error("Expected a binary G-Buffer frame");
      const sample = decodeLiveFrame(new Uint8Array(event.data));
      const { header } = sample;
      if (header.registry) registry = {
        streamId: header.streamId, revision: header.registryRevision,
        entities: new Map(header.registry.map(entry => [entry.index, entry])),
      };
      if (usesEntityRegistry(header.channels.map(({ name }) => name)) &&
        (registry?.streamId !== header.streamId || registry.revision !== header.registryRevision))
        throw Error("Missing entity registry for this frame");
      // Read dictionary changes before dropping intermediate frames for painting.
      pending = sample;
      redraw ??= requestAnimationFrame(drawLatest);
    } catch {
      pending = undefined;
      showStatus("收到无效的 G-Buffer 帧");
    }
  };
  peer.onclose = () => {
    if (socket === peer) disconnect("连接已关闭 · 可重新连接");
  };
});

window.addEventListener("pagehide", () => disconnect("未连接"));

async function loadWorkspace() {
  try {
    const response = await fetch(import.meta.env.BASE_URL + WORLD_API);
    if (!response.ok) throw Error("Could not open workspace");
    const workspace = await response.json();
    if (workspace.pending) return showStatus("等待创建世界");
    world.value = workspace.id;
    toggle.disabled = false;
  } catch {
    showStatus("请通过 WorldSplice 预览服务打开此页");
  }
}

void loadWorkspace();
