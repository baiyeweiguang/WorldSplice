import { Matrix4, Quaternion, Vector3 } from "three";
import type { LiveFrameHeader } from "../live-gbuffer.ts";
import type { BoxSample, CaptureEntity, SkeletonSample } from "../proxy-channels.ts";
import type { Vec3 } from "../world/module-sdk.d.ts";

/** Draw a standalone structure preview in the frame's camera viewport. */
export function drawProxyPreview(context: CanvasRenderingContext2D, frame: LiveFrameHeader,
  boxes: readonly BoxSample[], skeletons: readonly SkeletonSample[], entities: ReadonlyMap<number, CaptureEntity>) {
  const view = new Matrix4().fromArray(frame.projection.view);
  const projection = new Matrix4().fromArray(frame.projection.projection);
  const { width, height } = context.canvas;
  const { near, far } = frame.camera;
  context.fillStyle = "#182326";
  context.fillRect(0, 0, width, height);
  function line(from: Vec3, to: Vec3) {
    const a = new Vector3().fromArray(from).applyMatrix4(view);
    const b = new Vector3().fromArray(to).applyMatrix4(view);
    for (const [limit, outside] of [[-near, (z: number) => z > -near], [-far, (z: number) => z < -far]] as const) {
      if (outside(a.z) && outside(b.z)) return;
      if (outside(a.z)) a.lerp(b, (limit - a.z) / (b.z - a.z));
      else if (outside(b.z)) b.lerp(a, (limit - b.z) / (a.z - b.z));
    }
    a.applyMatrix4(projection);
    b.applyMatrix4(projection);
    context.moveTo((a.x + 1) * width / 2, (1 - a.y) * height / 2);
    context.lineTo((b.x + 1) * width / 2, (1 - b.y) * height / 2);
  }
  context.lineWidth = 1.5;
  context.strokeStyle = "#62e6db";
  context.beginPath();
  for (const { center, rotation, halfSize } of boxes) {
    const orientation = new Quaternion().fromArray(rotation);
    const origin = new Vector3().fromArray(center);
    const corners = Array.from({ length: 8 }, (_, i) => new Vector3(
      (i & 1 ? 1 : -1) * halfSize[0], (i & 2 ? 1 : -1) * halfSize[1], (i & 4 ? 1 : -1) * halfSize[2],
    ).applyQuaternion(orientation).add(origin).toArray());
    for (let i = 0; i < corners.length; i++) {
      for (const axis of [1, 2, 4]) if (!(i & axis)) line(corners[i], corners[i ^ axis]);
    }
  }
  context.stroke();
  context.strokeStyle = "#ffd46f";
  context.beginPath();
  for (const { index, joints } of skeletons) {
    entities.get(index)?.joints?.forEach(({ parent }, i) => {
      if (parent !== -1) line(joints[i], joints[parent]);
    });
  }
  context.stroke();
}
