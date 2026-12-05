import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";

// Exercises the real Pi Radius implementation against an isolated loopback provider.
export async function loginFixture(home) {
  const pi = join(home, "pi"),
    id = "test-gateway";
  const paths = [];
  let base,
    remaining = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, base);
    const path = url.pathname;
    paths.push(path);
    if (path === "/v1/oauth/device") remaining = 2;
    if (path === "/v1/oauth/token" && remaining > 0) {
      remaining--;
      res
        .writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "authorization_pending" }));
      return;
    }
    const send = (data) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(data));
    };
    if (path === "/v1/oauth") send({ authorizationEndpoint: base + "/authorize" });
    else if (path === "/authorize") {
      const next = new URL(url.searchParams.get("redirect_uri"));
      assert.equal(next.hostname, "127.0.0.1");
      next.search = new URLSearchParams({ state: url.searchParams.get("state"), code: "simulated" });
      res.writeHead(302, { Location: next.href }).end();
    } else if (path === "/v1/oauth/device")
      send({
        device_code: "fixture-device",
        user_code: "ABCD-EFGH",
        verification_uri: base + "/device",
        expires_in: 30,
        interval: 1,
      });
    else if (path === "/v1/oauth/token")
      send({ access_token: "simulated-access", refresh_token: "simulated-refresh", expires_in: 3600 });
    else if (path === "/v1/config")
      send({
        baseUrl: base + "/v1",
        models: [
          {
            id: "test-chat",
            name: "Test Chat",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32768,
            maxTokens: 4096,
          },
        ],
      });
    else res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
  await mkdir(pi, { recursive: true });
  const file = join(pi, "models.json");
  const config = await readFile(file, "utf8").then(JSON.parse, () => ({ providers: {} }));
  config.providers[id] = { name: "Local Fixture", oauth: "radius", baseUrl: base + "/v1" };
  await writeFile(file, JSON.stringify(config));
  return {
    id,
    base,
    paths,
    async auth() {
      return JSON.parse(await readFile(join(pi, "auth.json"), "utf8"))[id];
    },
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}
