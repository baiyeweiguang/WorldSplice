import { z } from "zod";
import type { LiveChannelEntry } from "./capture-channels.ts";
import { semanticClassSchema } from "./world/entity-proxy.ts";
import type { Vec3 } from "./world/module-sdk.d.ts";

export const MAX_ENTITY_INDEX = 65535;
export const MAX_JOINTS = 256;
export const MAX_PROXY_BYTES = 4 * 1024 * 1024;
export const BOX_RECORD_BYTES = 42;
export const JOINT_RECORD_BYTES = 12;
export const SKELETON_PREFIX_BYTES = 4;

export const entityCaptureId = z.string().min(1).max(256);
export const jointTopologySchema = z.array(z.strictObject({
  name: z.string().min(1).max(128),
  parent: z.int().min(-1).max(MAX_JOINTS - 1),
})).min(1).max(MAX_JOINTS).refine(joints => {
  const visited = new Int16Array(joints.length).fill(-1);
  for (let start = 0; start < joints.length; start++) {
    let joint = start;
    while (joint !== -1) {
      if (joint < 0 || joint >= joints.length || visited[joint] === start) return false;
      if (visited[joint] !== -1) break;
      visited[joint] = start;
      joint = joints[joint].parent;
    }
  }
  return true;
}, "Invalid joint parent or cycle");

const metadataSchema = z.strictObject({
  id: entityCaptureId,
  index: z.int().min(2).max(MAX_ENTITY_INDEX),
  semanticClass: semanticClassSchema.optional(),
  bbox: z.boolean(),
  joints: jointTopologySchema.optional(),
});

export const entityRegistrySchema = z.array(metadataSchema).max(MAX_ENTITY_INDEX - 1).refine(entries =>
  new Set(entries.map(entry => entry.id)).size === entries.length &&
  entries.every((entry, i) => i === 0 || entry.index > entries[i - 1].index),
"Expected unique entity IDs and increasing indices");

export type CaptureEntity = z.infer<typeof metadataSchema>;
export type EntityRegistrySnapshot = { revision: number; entities: CaptureEntity[] };
export type BoxSample = { index: number; center: Vec3; rotation: [number,number,number,number]; halfSize: Vec3 };
export type SkeletonSample = { index: number; joints: Vec3[] };

export function packBoxes(boxes: readonly BoxSample[]) {
  const bytes = new Uint8Array(boxes.length * BOX_RECORD_BYTES);
  const view = new DataView(bytes.buffer);
  for (const [i, box] of boxes.entries()) {
    const offset = i * BOX_RECORD_BYTES;
    view.setUint16(offset, box.index, true);
    [...box.center, ...box.rotation, ...box.halfSize].forEach((value, component) =>
      view.setFloat32(offset + 2 + component * 4, value, true));
  }
  return { bytes, count: boxes.length };
}

export function packSkeletons(skeletons: readonly SkeletonSample[]) {
  const size = skeletons.reduce((sum, { joints }) => sum + SKELETON_PREFIX_BYTES + joints.length * JOINT_RECORD_BYTES, 0);
  if (size > MAX_PROXY_BYTES) throw Error("Skeleton channel exceeds frame budget");
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (const { index, joints } of skeletons) {
    view.setUint16(offset, index, true);
    view.setUint16(offset + 2, joints.length, true);
    offset += SKELETON_PREFIX_BYTES;
    for (const joint of joints) {
      for (const value of joint) {
        view.setFloat32(offset, value, true);
        offset += 4;
      }
    }
  }
  return { bytes, count: skeletons.length };
}

/** Read the selected pose channels against the dictionary for this frame. */
export function readProxyChannels(channels: readonly LiveChannelEntry[], payload: Uint8Array,
  entities: ReadonlyMap<number, CaptureEntity>) {
  const boxes: BoxSample[] = [];
  const skeletons: SkeletonSample[] = [];
  for (const channel of channels) {
    if (channel.name !== "bbox3d" && channel.name !== "skeleton3d") continue;
    const view = new DataView(payload.buffer, payload.byteOffset + channel.offset, channel.byteLength);
    if (channel.count === undefined) throw Error("Missing proxy record count");
    const point = (offset: number): Vec3 => [view.getFloat32(offset,true), view.getFloat32(offset+4,true), view.getFloat32(offset+8,true)];
    let last = 1;
    let offset = 0;
    for (let i = 0; i < channel.count; i++) {
      const index = view.getUint16(offset, true);
      const entity = entities.get(index);
      if (index <= last || !entity) throw Error("Invalid proxy entity index " + index);
      last = index;
      if (channel.name === "bbox3d") {
        const center = point(offset + 2);
        const rotation: BoxSample["rotation"] = [...point(offset + 14), view.getFloat32(offset + 26, true)];
        const halfSize = point(offset + 30);
        if (!entity.bbox || !center.every(Number.isFinite) || !rotation.every(Number.isFinite) ||
          Math.abs(Math.hypot(...rotation) - 1) > 1e-3 || !halfSize.every(value => Number.isFinite(value) && value > 0))
          throw Error("Invalid box pose for " + entity.id);
        boxes.push({ index, center, rotation, halfSize });
        offset += BOX_RECORD_BYTES;
      } else {
        const count = view.getUint16(offset + 2, true);
        offset += SKELETON_PREFIX_BYTES;
        if (count !== entity.joints?.length || offset + count * JOINT_RECORD_BYTES > view.byteLength)
          throw Error("Invalid joint count for " + entity.id);
        const joints: Vec3[] = [];
        for (let joint = 0; joint < count; joint++) {
          const position = point(offset);
          if (!position.every(Number.isFinite)) throw Error("Invalid joint pose for " + entity.id);
          joints.push(position);
          offset += JOINT_RECORD_BYTES;
        }
        skeletons.push({ index, joints });
      }
    }
    if (offset !== view.byteLength) throw Error("Invalid " + channel.name + " byte count");
  }
  return { boxes, skeletons };
}
