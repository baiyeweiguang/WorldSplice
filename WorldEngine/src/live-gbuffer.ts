import { z } from "zod";
import { dimensionsSchema, frameBytes, MAX_PIXELS, PLANES } from "./gbuffer.ts";
import { sampledCameraSchema, TICK_RATE, worldSchema } from "./world/state.ts";
import { frameProjection, frameState } from "./frame-state.ts";

import {previewCapture} from "./renderer/render-profile.ts";
import { CHANNELS,channelComponents,channelLayout } from "./capture-channels.ts";
export const LIVE_SIZE = {width:previewCapture.width,height:previewCapture.height};
export const LIVE_FPS = previewCapture.fps;
export const LIVE_FORMAT = "cwm-live-v2";
const MAX_HEADER_BYTES = 4 * 1024 * 1024;
const maxComponents=Math.max(3*PLANES.length, Object.values(channelComponents).reduce((a,b)=>a+b,0));
export const MAX_LIVE_PACKET_BYTES = MAX_PIXELS * maxComponents + MAX_HEADER_BYTES + 4;
export const livePacketLimit = (size:{width:number;height:number})=>size.width*size.height*maxComponents+MAX_HEADER_BYTES+4;
export const NAMED_LIVE_FORMAT="cwm-live-v3";

const headerSchema = dimensionsSchema.safeExtend({
  format: z.enum([LIVE_FORMAT,NAMED_LIVE_FORMAT]),
  referenceFrame:z.int().nonnegative().nullable().optional(),
  referenceTick:z.int().nonnegative().nullable().optional(),
  channels:z.array(z.strictObject({name:z.enum(CHANNELS),encoding:z.string(),offset:z.int().nonnegative(),byteLength:z.int().positive()})).min(1).max(CHANNELS.length).optional(),
  semanticGroups:z.array(z.string()).max(65534).optional(),
  roundId: z.uuid(),
  state: frameState,
  streamId: z.uuid(),
  frame: z.int().nonnegative(),
  baselineRevision: z.int().nonnegative(),
  baseline: worldSchema.optional(),
  tick: z.int().nonnegative(),
  tickRate: z.literal(TICK_RATE),
  worldId: z.string().min(1).max(64),
  worldRevision: z.int().nonnegative(),
  camera: sampledCameraSchema,
  projection:frameProjection,
}).strict().refine(({worldRevision,worldId,baselineRevision,baseline})=>
  baselineRevision===worldRevision && (!baseline || (baseline.revision===worldRevision && baseline.worldId===worldId)),
  "Frame and baseline must identify the same world revision");

/** 描述采样时的相机、世界修订和物理 tick，frame=0 或基线变更帧带有完整场景基线。 */
export type LiveFrameHeader = z.infer<typeof headerSchema>;

/** 按小端帧头长度、UTF-8 JSON、原始像素的顺序封装 WebSocket 消息。 */
export function encodeLiveFrame(header: LiveFrameHeader, pixels: Uint8Array): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.byteLength > MAX_HEADER_BYTES) throw new Error("Live World State exceeds frame budget");
  const packet = new Uint8Array(4 + json.length + pixels.length);
  new DataView(packet.buffer).setUint32(0, json.length, true);
  packet.set(json, 4);
  packet.set(pixels, 4 + json.length);
  return packet;
}

/** 校验实时帧的格式和长度，返回原数据上的像素视图。 */
export function decodeLiveFrame(packet: Uint8Array): { header: LiveFrameHeader; pixels: Uint8Array } {
  if (packet.byteLength < 4 || packet.byteLength > MAX_LIVE_PACKET_BYTES) throw new Error("Invalid live frame size");
  const length = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(0, true);
  if (!length || length > MAX_HEADER_BYTES || length + 4 > packet.byteLength) throw new Error("Invalid live frame header length");
  const header = headerSchema.parse(JSON.parse(new TextDecoder().decode(packet.subarray(4, 4 + length))));
  const pixels = packet.subarray(4 + length);
  const motion=header.channels?.some(c=>c.name==="motion");
  if(motion ? header.referenceFrame===undefined || header.referenceTick===undefined ||
    (header.referenceFrame===null)!==(header.referenceTick===null) ||
    (header.referenceFrame!==null && header.referenceFrame>=header.frame) ||
    (header.referenceTick!==null && header.referenceTick>header.tick)
    : header.referenceFrame!==undefined || header.referenceTick!==undefined)throw Error("Invalid motion reference");
  let expected=frameBytes(header);
  if(header.format===NAMED_LIVE_FORMAT){
    if(!header.channels)throw Error("Missing channel layout");
    const layout=channelLayout(header.channels.map(c=>c.name),header);
    if(layout.some((c,i)=>{const actual=header.channels![i];return c.name!==actual.name || c.encoding!==actual.encoding || c.offset!==actual.offset || c.byteLength!==actual.byteLength;}))
      throw Error("Invalid channel layout");
    expected=layout.at(-1)!.offset+layout.at(-1)!.byteLength;
  }else if(header.channels || header.semanticGroups)throw Error("Unexpected legacy frame fields");
  if (pixels.byteLength !== expected) throw new Error("Invalid live G-Buffer length");
  return { header, pixels };
}
