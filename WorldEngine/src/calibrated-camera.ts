import { assertRigid, webGLProjection } from "./coordinates/index.ts";
import { Matrix4, PerspectiveCamera } from "three";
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
  const { cameraToWorld: pose, fy, near: n, far: f } = calibratedCameraSchema.parse(input);
  const matrix = new Matrix4().fromArray(pose);
  assertRigid(pose);

  const camera = new PerspectiveCamera((2 * Math.atan(h / (2 * fy)) * 180) / Math.PI, w / h, n, f);
  camera.matrixAutoUpdate = false;
  camera.matrix.copy(matrix);
  matrix.decompose(camera.position, camera.quaternion, camera.scale);
  camera.updateMatrixWorld(true);
  camera.projectionMatrix.fromArray(webGLProjection(input, size));
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  return camera;
}
