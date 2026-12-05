import { Matrix4, PerspectiveCamera, Vector3 } from "three";
import { z } from "zod";
import { dimensionsSchema, type Dimensions } from "./gbuffer.ts";

export const calibratedCameraSchema = z
  .strictObject({
    // Column-major Three.js camera-to-world rigid transform.
    cameraToWorld: z.array(z.number()).length(16),
    fx: z.number().positive(),
    fy: z.number().positive(),
    cx: z.number(),
    cy: z.number(),
    skew: z.number(),
    near: z.number().positive(),
    far: z.number().positive(),
  })
  .refine((c) => c.far > c.near, "Invalid clipping interval");

export type CalibratedCamera = z.infer<typeof calibratedCameraSchema>;

/** Intrinsics use image coordinates with integer centers, x right and y down. */
export function makeCalibratedCamera(input: CalibratedCamera, size: Dimensions) {
  const { width: w, height: h } = dimensionsSchema.parse(size);
  const { cameraToWorld: pose, fx, fy, cx, cy, skew, near: n, far: f } = calibratedCameraSchema.parse(input);
  const matrix = new Matrix4().fromArray(pose);
  const axes = [0, 1, 2].map((i) => new Vector3().setFromMatrixColumn(matrix, i));
  if (
    [3, 7, 11].some((i) => Math.abs(pose[i]) > 1e-8) ||
    Math.abs(pose[15] - 1) > 1e-8 ||
    matrix.determinant() <= 0 ||
    axes.some((v, i) => axes.some((u, j) => Math.abs(v.dot(u) - Number(i === j)) > 1e-4))
  ) {
    throw Error("Expected a rigid right-handed camera pose");
  }

  const camera = new PerspectiveCamera((2 * Math.atan(h / (2 * fy)) * 180) / Math.PI, w / h, n, f);
  camera.matrixAutoUpdate = false;
  camera.matrix.copy(matrix);
  matrix.decompose(camera.position, camera.quaternion, camera.scale);
  camera.updateMatrixWorld(true);
  camera.projectionMatrix.set(
    (2 * fx) / w,
    (-2 * skew) / w,
    1 - (2 * (cx + 0.5)) / w,
    0,
    0,
    (2 * fy) / h,
    (2 * (cy + 0.5)) / h - 1,
    0,
    0,
    0,
    -(f + n) / (f - n),
    (-2 * f * n) / (f - n),
    0,
    0,
    -1,
    0,
  );
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  return camera;
}
