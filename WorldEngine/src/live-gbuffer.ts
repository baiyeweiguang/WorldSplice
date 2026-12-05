import { z } from "zod";
import { dimensionsSchema, MAX_PIXELS } from "./gbuffer.ts";
import { sampledCameraSchema, TICK_RATE, worldSchema } from "./world/state.ts";
import { frameProjection, frameState } from "./frame-state.ts";

import {previewCapture} from "./renderer/render-profile.ts";
import { LIVE_CHANNELS, channelComponents, isPixelChannel, liveChannelEncoding, usesEntityRegistry } from "./capture-channels.ts";
import { BOX_RECORD_BYTES, entityRegistrySchema, JOINT_RECORD_BYTES, MAX_ENTITY_INDEX, MAX_JOINTS,
  MAX_PROXY_BYTES, SKELETON_PREFIX_BYTES } from "./proxy-channels.ts";
export const LIVE_SIZE = {width:previewCapture.width,height:previewCapture.height};
export const LIVE_FPS = previewCapture.fps;
export const LIVE_FORMAT = "cwm-live-v4";
const MAX_HEADER_BYTES = 4 * 1024 * 1024;
const maxComponents = Object.values(channelComponents).reduce((a, b) => a + b, 0);
const overhead = MAX_HEADER_BYTES + MAX_PROXY_BYTES + 4;
export const MAX_LIVE_PACKET_BYTES = MAX_PIXELS * maxComponents + overhead;
export const livePacketLimit = ({width,height}:{width:number;height:number}) => width * height * maxComponents + overhead;

const headerSchema = dimensionsSchema.safeExtend({
  format: z.literal(LIVE_FORMAT),
  referenceFrame:z.int().nonnegative().nullable().optional(),
  referenceTick:z.int().nonnegative().nullable().optional(),
  channels: z.array(z.strictObject({
    name: z.enum(LIVE_CHANNELS), encoding: z.string(), offset: z.int().nonnegative(),
    byteLength: z.int().nonnegative(), count: z.int().min(0).max(MAX_ENTITY_INDEX - 1).optional(),
  })).min(1).max(LIVE_CHANNELS.length),
  registryRevision: z.int().nonnegative(),
  registry: entityRegistrySchema.optional(),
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

/** 按小端帧头长度、UTF-8 JSON、通道负载的顺序封装 WebSocket 消息。 */
export function encodeLiveFrame(header: LiveFrameHeader, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.byteLength > MAX_HEADER_BYTES) throw new Error("Live World State exceeds frame budget");
  const packetSize = 4 + json.length + payload.length;
  if (packetSize > livePacketLimit(header)) throw Error("Live channel payload exceeds frame budget");
  const packet = new Uint8Array(packetSize);
  new DataView(packet.buffer).setUint32(0, json.length, true);
  packet.set(json, 4);
  packet.set(payload, 4 + json.length);
  return packet;
}

/** 校验帧头和通道布局，返回原数据上的通道负载视图。 */
export function decodeLiveFrame(packet: Uint8Array): { header: LiveFrameHeader; pixels: Uint8Array } {
  if (packet.byteLength < 4 || packet.byteLength > MAX_LIVE_PACKET_BYTES) throw new Error("Invalid live frame size");
  const length = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(0, true);
  if (!length || length > MAX_HEADER_BYTES || length + 4 > packet.byteLength) throw new Error("Invalid live frame header length");
  const header = headerSchema.parse(JSON.parse(new TextDecoder().decode(packet.subarray(4, 4 + length))));
  const pixels = packet.subarray(4 + length);
  const motion=header.channels.some(c=>c.name==="motion");
  if(motion ? header.referenceFrame===undefined || header.referenceTick===undefined ||
    (header.referenceFrame===null)!==(header.referenceTick===null) ||
    (header.referenceFrame!==null && header.referenceFrame>=header.frame) ||
    (header.referenceTick!==null && header.referenceTick>header.tick)
    : header.referenceFrame!==undefined || header.referenceTick!==undefined)throw Error("Invalid motion reference");
  if (!usesEntityRegistry(header.channels.map(channel => channel.name)) && (header.registry || header.registryRevision !== 0))
    throw Error("Unexpected entity registry");
  let offset = 0, last = -1, structureBytes = 0;
  for (const { name, encoding, offset: start, byteLength, count } of header.channels) {
    const order = LIVE_CHANNELS.indexOf(name);
    if (order <= last || encoding !== liveChannelEncoding[name] || offset !== start)
      throw Error("Invalid live channel layout");
    if (isPixelChannel(name)) {
      if (count !== undefined || byteLength !== header.width * header.height * channelComponents[name])
        throw Error("Invalid pixel channel length");
    } else {
      const invalidCount = count === undefined || (name === "bbox3d" ? byteLength !== count * BOX_RECORD_BYTES :
        byteLength < count * (SKELETON_PREFIX_BYTES + JOINT_RECORD_BYTES) ||
        byteLength > count * (SKELETON_PREFIX_BYTES + MAX_JOINTS * JOINT_RECORD_BYTES));
      if (invalidCount) throw Error("Invalid proxy channel length");
      structureBytes += byteLength;
    }
    offset += byteLength;
    last = order;
  }
  if (structureBytes > MAX_PROXY_BYTES || offset !== pixels.byteLength) throw Error("Invalid live channel payload length");
  return { header, pixels };
}
