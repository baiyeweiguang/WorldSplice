import { composeRigid, invertRigid, transformPoint, type Transform, type Vec3 } from "./rigid.ts";

export type Intrinsics = { fx: number; fy: number; cx: number; cy: number; skew: number };
type Camera = Intrinsics & { cameraToWorld: Transform };
type Clip = { near: number; far: number };
type ImageSize = { width: number; height: number };

// Same camera origin. OpenCV axes right/down/forward, graphics axes right/up/back.
// This half turn is its own inverse. World axes stay unchanged.
const flipYZ = [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1];
export function openCVViewToGraphicsPose(worldToCV: Transform) {
  return composeRigid(invertRigid(worldToCV), flipYZ);
}
export function graphicsPoseToOpenCVView(graphicsToWorld: Transform) {
  return composeRigid(flipYZ, invertRigid(graphicsToWorld));
}

function validate(k: Intrinsics) {
  if (![k.fx, k.fy, k.cx, k.cy, k.skew].every(Number.isFinite) || k.fx <= 0 || k.fy <= 0)
    throw Error("Invalid pinhole intrinsics");
}

/** Snapshot both transforms once per view. Integer pixel centers, u right, v down.
 * Depth is distance along the forward axis in world units. No viewport clipping.
 */
export function pixelMapping(camera: Camera) {
  validate(camera);
  const { fx, fy, cx, cy, skew } = camera;
  const worldToCV = graphicsPoseToOpenCVView(camera.cameraToWorld);
  const cvToWorld = composeRigid(camera.cameraToWorld, flipYZ);
  return {
    pixelToWorld(u: number, v: number, z: number): Vec3 {
      if (!Number.isFinite(z) || z <= 0 || !Number.isFinite(u) || !Number.isFinite(v))
        throw Error("Invalid pixel or depth");
      const y = ((v - cy) * z) / fy;
      return transformPoint(cvToWorld, [((u - cx) * z - skew * y) / fx, y, z]);
    },
    worldToPixel(p: Vec3) {
      const [x, y, z] = transformPoint(worldToCV, p);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || z <= 0) return null;
      return { u: (fx * x + skew * y) / z + cx, v: (fy * y) / z + cy, z };
    },
  };
}

/** Graphics camera coordinates to WebGL clip space. NDC depth spans [-1,1]. */
export function webGLProjection(k: Intrinsics & Clip, { width: w, height: h }: ImageSize) {
  validate(k);
  const { fx, fy, cx, cy, skew, near: n, far: f } = k;
  if (!(n > 0 && f > n && Number.isFinite(n) && Number.isFinite(f))) throw Error("Invalid clipping interval");
  if (![w, h].every((x) => Number.isSafeInteger(x) && x > 0)) throw Error("Invalid image dimensions");
  return [
    (2 * fx) / w,
    0,
    0,
    0,
    (-2 * skew) / w,
    (2 * fy) / h,
    0,
    0,
    1 - (2 * (cx + 0.5)) / w,
    (2 * (cy + 0.5)) / h - 1,
    -(f + n) / (f - n),
    -1,
    0,
    0,
    (-2 * f * n) / (f - n),
    0,
  ];
}
