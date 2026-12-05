import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { mkdtempDisposable, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { modelFixture } from "./helpers/model-fixture.mjs";
import { modelCard } from "../src/server/models.ts";
import { piLaunch } from "../src/server/pi-launch.ts";
import { RpcClient } from "../../WorldAgent/pi/packages/coding-agent/dist/bundle/index.js";
const received = [];
const server = createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(404).end();
    return;
  }
  let data = "";
  for await (const chunk of req) data += chunk;
  const model = JSON.parse(data).model;
  received.push(model);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [delta, finish_reason] of [
    [{ role: "assistant", content: "done" }, null],
    [{}, "stop"],
  ])
    res.write(
      "data: " +
        JSON.stringify({
          id: "id",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n",
    );
  res.end("data: [DONE]\n\n");
});
await using d = await mkdtempDisposable(join(tmpdir(), "global-model-"));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.WORLDSPLICE_HOME = join(d.path, "user");
process.env.PI_CODING_AGENT_DIR = join(d.path, "ignored");
const pi = await modelFixture(
  process.env.WORLDSPLICE_HOME,
  "http://127.0.0.1:" + server.address().port + "/v1",
);
const a = { provider: "studio", id: "model-a" },
  b = { provider: "workshop", id: "model-b" };
const clients = new Set();
async function connect(name) {
  const world = join(d.path, name, "world");
  await mkdir(join(world, ".pi", "agent"), { recursive: true });
  for (const path of [".pi/settings.json", ".pi/agent/settings.json"])
    await writeFile(join(world, path), JSON.stringify({ defaultProvider: a.provider, defaultModel: a.id }));
  const launch = piLaunch(d.path, world, {});
  assert.equal(launch.env.PI_CODING_AGENT_DIR, pi);
  launch.cliPath = resolve("../WorldAgent/pi/packages/coding-agent/dist/bundle/cli.js");
  launch.args = [
    "--continue",
    "--session-dir",
    join(d.path, "sessions", name),
    "--no-tools",
    "--no-extensions",
    "--no-mcp",
  ];
  const c = new RpcClient(launch);
  clients.add(c);
  await c.start();
  return c;
}
async function send(c, id) {
  const n = received.length;
  await c.promptAndWait("hello", undefined, 18000);
  assert.deepEqual(received.slice(n), [id]);
}
try {
  const first = await connect("first");
  await send(first, a.id);
  const second = await connect("second");
  await send(second, a.id);
  await second.stop();
  clients.delete(second);
  const { current, models } = await modelCard(b);
  assert.equal(current.id, b.id);
  assert.equal(models[0].id, b.id);
  assert.ok(!JSON.stringify(models).includes("test-only"));
  const content = await readFile(join(pi, "settings.json"), "utf8");
  const settings = JSON.parse(content);
  assert.equal(settings.defaultProvider, b.provider);
  assert.equal(settings.defaultModel, b.id);
  assert.equal(settings.quietStartup, true);
  await assert.rejects(modelCard({ provider: "unknown", id: "bad" }));
  assert.equal(await readFile(join(pi, "settings.json"), "utf8"), content);
  await send(first, b.id);
  const resumed = await connect("second");
  assert.ok((await resumed.getMessages()).length > 0);
  await send(resumed, b.id);
  await first.setModel(a.provider, a.id);
  await send(resumed, a.id);
  console.log("Pi requests from active and resumed worlds:", received.join(", "));
} finally {
  await Promise.all([...clients].map((c) => c.stop()));
  server.closeAllConnections();
  server.close();
}
