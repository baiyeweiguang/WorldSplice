import { resolve } from "node:path";
import { piSdkUrl } from "./pi-sdk.ts";
import { piDirectory } from "./model-profile.ts";
import type { Action, Method, Notice, Prompt, Provider, Step } from "../shared/provider-login.ts";

type SDK = typeof import("../../../WorldAgent/pi/packages/coding-agent/dist/index.js");
const abort = new AbortController();
let seq = 0,
  notices: Notice[] = [];
let pending: { prompt: Prompt & { seq: number }; resolve(value: string): void } | undefined;
process.once("disconnect", () => {
  abort.abort();
  setTimeout(() => process.exit(), 1200).unref();
});
function emit(step: Step) {
  if (process.connected)
    process.send!(step, undefined, undefined, (err: Error | null) => {
      if (err || step.phase === "done" || step.phase === "error") process.exit();
    });
}
const waiting = () => emit({ phase: "waiting", notices, prompt: pending?.prompt });
function notify(event: Notice) {
  // Retain links and instructions when progress or a parallel manual prompt arrives.
  notices = [...notices.filter((n) => n.type !== event.type || n.type === "info"), event].slice(-12);
  waiting();
}
function prompt({ signal: local, ...content }: Prompt): Promise<string> {
  const signal = local ? AbortSignal.any([local, abort.signal]) : abort.signal;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (pending) throw Error("Unexpected concurrent prompt");
    const stop = () => {
      pending = undefined;
      waiting();
      reject(Error("Cancelled"));
    };
    signal.addEventListener("abort", stop, { once: true });
    pending = {
      prompt: { ...content, seq: ++seq },
      resolve(value) {
        signal.removeEventListener("abort", stop);
        pending = undefined;
        waiting();
        resolve(value);
      },
    };
    waiting();
  });
}
const signal = abort.signal;
async function run() {
  const sdk: SDK = await import(
    await piSdkUrl(
      resolve(import.meta.dirname, "../../../WorldAgent/pi/packages/coding-agent/dist/bundle/index.js"),
    )
  );
  const { modelRuntime: rt, settingsManager: config } = await sdk.createLoginServices(
    piDirectory(),
    piDirectory(),
  );
  const providers: Provider[] = rt
    .getProviders()
    .map((p) => {
      const methods: Provider["methods"] = [];
      if (p.auth.oauth) methods.push({ type: "oauth", label: p.auth.oauth.name, interactive: true });
      if (p.auth.apiKey)
        methods.push({ type: "api_key", label: p.auth.apiKey.name, interactive: !!p.auth.apiKey.login });
      return { id: p.id, name: p.name, configured: rt.getProviderAuthStatus(p.id).configured, methods };
    })
    .filter((p) => p.methods.length)
    .sort((a, b) => a.name.localeCompare(b.name));
  let started = false;
  async function login(provider: string, method: Method) {
    const first = rt.getAvailableSnapshot().length === 0;
    let warning: string | undefined;
    try {
      await rt.login(
        provider,
        method,
        { signal, notify, prompt },
        { getDeviceId: () => config.getOrCreateDeviceId() },
      );
    } catch (e) {
      if (!(e instanceof sdk.CredentialSynchronizationError)) {
        // Provider errors can contain credentials, callback URLs or response bodies.
        emit({ phase: "error", message: "登录未完成，请检查输入、网络或浏览器授权后重试。" });
        return;
      }
    }
    emit({ phase: "saved" });
    try {
      const result = await rt.refresh({
        providers: [provider],
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (result.aborted || result.errors.size) warning = "模型刷新未完成，正在使用缓存。";
      if (first) {
        const models = rt.getAvailableSnapshot().filter((m) => m.provider === provider);
        const preferred = (sdk.defaultModelPerProvider as Record<string, string>)[provider];
        const model = models.find((m) => m.id === preferred) ?? models[0];
        const selection = await config.readGlobalModelSelection();
        if (model && !selection.provider && !selection.id)
          config.setDefaultModelAndProvider(provider, model.id);
      }
      await config.flush();
    } catch {
      warning = "请重新读取模型列表。";
    }
    emit({ phase: "done", warning });
  }
  process.on("message", (msg: Action) => {
    if (msg.action === "start" && !started) {
      started = true;
      void login(msg.provider, msg.method).catch(() =>
        emit({ phase: "error", message: "无法启动 Pi 登录。" }),
      );
    } else if (msg.action === "answer" && pending?.prompt.seq === msg.seq) pending.resolve(msg.value);
  });
  emit({ phase: "providers", providers });
}
await run().catch(() => emit({ phase: "error", message: "无法读取 Pi 提供方，请检查全局配置。" }));
