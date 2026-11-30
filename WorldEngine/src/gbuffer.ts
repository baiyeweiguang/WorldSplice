import { z } from "zod";
import { cameraSchema, sampledCameraSchema, TICK_RATE } from "./world/state.ts";

import { frameProjection, frameState } from "./frame-state.ts";

export const GBUFFER_FORMAT = "cwm-gbuffer-v1";
/** 文件和实时帧共用的平面顺序，每个平面由紧密排列的 RGB8 像素组成。 */
export const PLANES = ["albedo", "depth", "metallic", "normal", "roughness"] as const;
export const MAX_PIXELS = 1_048_576;
export const MAX_EDGE = 4096;

/** 同时限制单边长度和总像素数，约束单帧读回和传输的内存开销。 */
export const dimensionsSchema = z.object({
  width: z.int().positive().max(MAX_EDGE),
  height: z.int().positive().max(MAX_EDGE),
}).refine(({ width, height }) => width * height <= MAX_PIXELS, `Expected at most ${MAX_PIXELS} pixels`);

export type Dimensions = z.infer<typeof dimensionsSchema>;

/** 采集帧率须整除物理频率，使相邻帧之间相隔整数个 tick。 */
export const fpsSchema = z.int().positive().refine((fps) => TICK_RATE % fps === 0, "FPS must divide 60 evenly");

export function frameBytes({ width, height }: Dimensions): number {
  return width * height * PLANES.length * 3;
}

/** Display packed depth as near-white/far-black grayscale with a black background. */
export function depthPreviewShade(high: number, low: number, coverage: number): number {
  return coverage === 0 ? 0 : 255 - Math.round((high * 256 + low) / 257);
}

export function framePath(index: number, extension: "gbuf" | "png"): string {
  return `frames/${String(index).padStart(6, "0")}.${extension}`;
}

export function frameImagePath(index: number, kind: "rgb" | "white-model"): string {
  return `frames/${String(index).padStart(6, "0")}.${kind}.png`;
}

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const imageFile = z.strictObject({ file: z.string(), sha256: digest });
const frameSchema = z.strictObject({
  index: z.int().nonnegative(),
  tick: z.int().nonnegative(),
  camera: sampledCameraSchema,
  projection: frameProjection,
  state: frameState,
  file: z.string(),
  sha256: digest,
  images: z.strictObject({ rgb: imageFile, whiteModel: imageFile }).optional(),
});

/** 离线序列清单，帧索引、路径和 tick 都须与声明的采样间隔一致。 */
export const sequenceSchema = dimensionsSchema.safeExtend({
  schemaVersion: z.literal(1),
  format: z.literal(GBUFFER_FORMAT),
  fps: fpsSchema,
  tickRate: z.literal(TICK_RATE),
  worldId: z.string(),
  worldRevision: z.int().nonnegative(),
  roundId: z.uuid(),
  camera: cameraSchema,
  frames: z.array(frameSchema).min(1),
}).strict().refine(({ frames, fps }) => frames.every((frame, index) => (
  frame.index === index && frame.file === framePath(index, "gbuf")
  && frame.tick === frames[0].tick + index * (TICK_RATE / fps)
  && (frame.images
    ? !!frames[0].images && frame.images.rgb.file === frameImagePath(index, "rgb")
      && frame.images.whiteModel.file === frameImagePath(index, "white-model")
    : !frames[0].images)
)), {
  path: ["frames"],
  message: "Frame indices, paths and ticks must match the declared sequence",
});

export type Sequence = z.infer<typeof sequenceSchema>;
