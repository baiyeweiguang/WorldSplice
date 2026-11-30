import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { PNG } from "pngjs";
import { dimensionsSchema, frameBytes, GBUFFER_FORMAT, MAX_EDGE, MAX_PIXELS, type Dimensions } from "../gbuffer.ts";

/** 用 G-Buffer 的法线和材质做固定光照诊断，输出同尺寸的 RGB PNG。 */
function renderMockFrame(frame: Uint8Array, { width, height }: Dimensions): Buffer {
  const image = new PNG({ width, height });
  // stride 是一个 RGB8 平面的字节数，用于定位同一像素的各项属性。
  const stride = width * height * 3;
  for (let pixel = 0, output = 0; pixel < stride; pixel += 3, output += 4) {
    image.data[output + 3] = 255;
    if (frame[stride + pixel + 2] === 0) {
      const horizon = Math.floor(pixel / (width * 3)) / height;
      image.data.set([20 + 20 * horizon, 29 + 26 * horizon, 43 + 27 * horizon], output);
      continue;
    }

    const depth = (frame[stride + pixel] * 256 + frame[stride + pixel + 1]) / 65535;
    const metallic = frame[2 * stride + pixel] / 255;
    const roughness = frame[4 * stride + pixel] / 255;
    const nx = frame[3 * stride + pixel] / 127.5 - 1;
    const ny = frame[3 * stride + pixel + 1] / 127.5 - 1;
    const nz = frame[3 * stride + pixel + 2] / 127.5 - 1;
    const diffuse = Math.max(0, nx * 0.4 + ny * 0.82 - nz * 0.4);
    const light = 0.35 + 0.62 * diffuse * (1 - 0.36 * metallic);
    const highlight = Math.pow(diffuse, 2 + 8 * (1 - roughness)) * (1 - roughness) * (16 + 45 * metallic);
    const haze = 0.48 * depth;
    for (let component = 0; component < 3; component++) {
      const lit = light * frame[pixel + component] + highlight;
      image.data[output + component] = Math.min(255, Math.round(lit * (1 - haze) + (60 + 15 * component) * haze));
    }
  }
  return PNG.sync.write(image, { colorType: 2 });
}

function sendJson(response: ServerResponse, status: number, data: object): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/health") {
    sendJson(response, 200, { renderer: "mock-v1", gbufferFormat: GBUFFER_FORMAT, maxPixels: MAX_PIXELS, maxEdge: MAX_EDGE });
    return;
  }
  if (request.method !== "POST" || url.pathname !== "/v1/render-frame") {
    sendJson(response, 404, { error: "Route not found" });
    return;
  }

  const size = dimensionsSchema.safeParse({ width: Number(url.searchParams.get("width")), height: Number(url.searchParams.get("height")) });
  if (!size.success) {
    sendJson(response, 400, { error: "Invalid frame dimensions" });
    return;
  }
  if (request.headers["content-type"] !== "application/octet-stream" || request.headers["x-gbuffer-format"] !== GBUFFER_FORMAT) {
    sendJson(response, 415, { error: "Expected application/octet-stream and X-GBuffer-Format: cwm-gbuffer-v1" });
    return;
  }

  // 请求体必须正好是一帧，按分辨率限制累计读取的字节数。
  const expected = frameBytes(size.data);
  const declared = request.headers["content-length"];
  if (declared !== undefined && Number(declared) !== expected) {
    sendJson(response, Number(declared) > expected ? 413 : 400, { error: `Expected ${expected} bytes` });
    return;
  }

  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > expected) {
      response.setHeader("Connection", "close");
      sendJson(response, 413, { error: `Expected ${expected} bytes` });
      return;
    }
    chunks.push(chunk);
  }
  if (length !== expected) {
    sendJson(response, 400, { error: `Expected ${expected} bytes` });
    return;
  }

  const png = renderMockFrame(Buffer.concat(chunks, length), size.data);
  response.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length });
  response.end(png);
}

export function createMockServer() {
  return createServer({ requestTimeout: 30_000 }, (request, response) => {
    void handle(request, response).catch((error: unknown) => {
      console.error(error);
      if (!response.headersSent) sendJson(response, 500, { error: "Mock render failed" });
      else response.destroy();
    }).finally(() => request.resume());
  });
}
