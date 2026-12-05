import assert from "node:assert/strict";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { loginFixture } from "./helpers/login-fixture.mjs";
import { providerLogins } from "../src/server/provider-login.ts";
import { modelCard } from "../src/server/models.ts";

await using tmp = await mkdtempDisposable(join(tmpdir(), "pi-card-"));
process.env.WORLDSPLICE_HOME = tmp.path;
delete process.env.PI_OFFLINE;
process.env.NO_PROXY = "localhost,127.0.0.1";
using fixture = await loginFixture(tmp.path);
const service = providerLogins(resolve("src/server/provider-worker.ts"));
let token;
const call = (action, fields = {}) => service.request({ action, token, ...fields });
async function wait(until) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const { step } = call("poll");
    assert.doesNotMatch(JSON.stringify(step), /simulated-access|simulated-refresh|simulated-key/);
    if (until(step)) return step;
    if (step.phase === "error") throw Error(step.message);
    await sleep(60);
  }
  throw Error("Login timed out");
}
const ask = async (type) => (await wait((s) => s.prompt?.type === type)).prompt;
const answer = (prompt, value) => call("answer", { seq: prompt.seq, value });
async function start(method, provider = fixture.id) {
  if (token) call("cancel");
  token = call("open").token;
  const { providers } = await wait((s) => s.phase === "providers");
  assert(providers.some((p) => p.id === "openai-codex"));
  assert(providers.some((p) => p.id === "llama.cpp"));
  assert(
    providers.some((p) => p.id === provider),
    provider,
  );
  assert.throws(() => call("start", { provider: "missing", method }));
  call("start", { method, provider });
}
try {
  await start("api_key");
  answer(await ask("secret"), "simulated-key");
  await wait((s) => s.phase === "done");
  assert.equal((await fixture.auth()).key, "simulated-key");
  const catalog = await modelCard();
  assert(catalog.models.some((m) => m.id === "test-chat"));
  assert(!JSON.stringify(catalog).includes("simulated-key"));
  console.log("API key stored via Pi and dynamic model listed");
  await start("oauth");
  const method = await ask("select");
  assert.throws(() => answer(method, "unknown"));
  answer(method, "browser");
  const { notices } = await wait((s) => s.notices?.some((n) => n.type === "auth_url"));
  const url = notices.find((n) => n.type === "auth_url").url;
  assert.equal(new URL(url).origin, fixture.base);
  assert((await fetch(url)).ok);
  await wait((s) => s.phase === "done");
  assert.equal((await fixture.auth()).access, "simulated-access");
  assert(fixture.paths.includes("/v1/oauth/token"));
  console.log("OAuth redirect and local callback completed");
  await start("oauth");
  answer(await ask("select"), "device-code");
  await wait((s) => s.notices?.some((n) => n.userCode === "ABCD-EFGH"));
  await wait((s) => s.phase === "done");
  assert(fixture.paths.includes("/v1/oauth/device"));
  const picked = await modelCard({ provider: fixture.id, id: "test-chat" });
  assert.equal(picked.current.id, "test-chat");
  console.log("Device code and polling completed");
  const authFile = join(tmp.path, "pi/auth.json"),
    before = await readFile(authFile, "utf8");
  await start("api_key", "llama.cpp");
  const host = await ask("text");
  answer(host, fixture.base);
  const key = await ask("secret");
  assert.equal(answer(host, "stale").step.prompt.seq, key.seq);
  // Local endpoint doesn't implement llama.cpp. A failed connection must not save credentials.
  answer(key, "simulated-key");
  await wait((s) => s.phase === "error");
  await start("api_key");
  const last = await ask("secret");
  call("cancel");
  assert.equal(answer(last, "stale").step.phase, "error");
  assert.equal(await readFile(authFile, "utf8"), before);
  console.log("Multi-step prompts, stale answers, failure and cancellation passed");
} finally {
  await service.close();
}
