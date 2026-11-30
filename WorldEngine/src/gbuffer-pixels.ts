import { frameBytes, type Dimensions } from "./gbuffer.ts";

/** GPU 读回的三个 RGBA8 附件，依次保存基色和覆盖、世界法线、深度和材质。 */
export type GeometryPixels = [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>];

/** Flip the GPU rows and expand the three render targets into five RGB8 planes. */
export function packGeometryPixels(size: Dimensions, [albedo, normal, depthSurface]: GeometryPixels): Uint8Array {
  const { width, height } = size;
  const frame = new Uint8Array(frameBytes(size));
  // 各 RGB8 平面连续存放，stride 是相邻平面起点的字节距离。
  const stride = width * height * 3;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = ((height - 1 - y) * width + x) * 4;
      const pixel = (y * width + x) * 3;
      const depth = stride + pixel;
      const metallic = 2 * stride + pixel;
      const worldNormal = 3 * stride + pixel;
      const roughness = 4 * stride + pixel;
      // 基色附件的 Alpha 标记几何覆盖，输出时将标记写入深度平面的 B 通道。
      if (albedo[source + 3] === 0) {
        frame[depth] = frame[depth + 1] = 255;
        frame[roughness] = frame[roughness + 1] = frame[roughness + 2] = 255;
        continue;
      }

      for (let component = 0; component < 3; component++) {
        frame[pixel + component] = albedo[source + component];
        frame[worldNormal + component] = normal[source + component];
        frame[metallic + component] = depthSurface[source + 2];
        frame[roughness + component] = depthSurface[source + 3];
      }
      frame[depth] = depthSurface[source];
      frame[depth + 1] = depthSurface[source + 1];
      frame[depth + 2] = 255;
    }
  }
  return frame;
}
