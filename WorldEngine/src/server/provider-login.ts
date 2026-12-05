import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { modelEnvironment } from "./model-profile.ts";
import type { LoginRequest, Step, Action, Snapshot } from "../shared/provider-login.ts";

// Each open card owns one short-lived Pi process, including its OAuth callback listener.
type Flow = { step: Step; child: ChildProcess; idle: NodeJS.Timeout; limit: NodeJS.Timeout };
export function providerLogins(worker: string, node = process.execPath) {
  const flows = new Map<string, Flow>();
  const children = new Set<Promise<void>>();
  function cancel(token: string) {
    const flow = flows.get(token);
    if (!flow) return;
    flows.delete(token);
    clearTimeout(flow.idle);
    clearTimeout(flow.limit);
    const child = flow.child;
    if (child.connected) child.disconnect();
    if (child.exitCode == null && child.signalCode == null) {
      const timer = setTimeout(() => child.kill(), 2500).unref();
      child.once("exit", () => clearTimeout(timer));
    }
  }
  function open() {
    if (flows.size >= 4) throw Error("Too many login cards");
    const token = randomUUID(),
      env = modelEnvironment();
    const child = fork(worker, [], {
      execPath: node,
      execArgv: [],
      cwd: env.PI_CODING_AGENT_DIR,
      env: { ...process.env, ...env },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      ...{ windowsHide: true },
    });
    const ended = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("close", () => resolve());
    });
    children.add(ended);
    void ended.then(() => children.delete(ended));
    const flow: Flow = {
      child,
      step: { phase: "loading" },
      idle: setTimeout(() => cancel(token), 120_000).unref(),
      limit: setTimeout(() => cancel(token), 20 * 60_000).unref(),
    };
    flows.set(token, flow);
    const stopped = () => {
      if (flow.step.phase === "saved")
        flow.step = { phase: "done", warning: "凭据已保存，请重新读取模型列表。" };
      else if (!["done", "error"].includes(flow.step.phase))
        flow.step = { phase: "error", message: "Pi 登录进程已结束，请重试。" };
    };
    child.on("message", (step: Step) => {
      flow.step = step;
    });
    child.on("error", stopped);
    child.on("disconnect", stopped);
    child.on("close", stopped);
    return { token, step: flow.step };
  }
  function request(input: unknown): Snapshot {
    const req = input as LoginRequest;
    if (req?.action === "open") return open();
    const token = req?.token;
    if (typeof token !== "string") throw Error("Invalid request");
    if (req.action === "cancel") {
      cancel(token);
      return { token, step: { phase: "error", message: "登录已取消。" } };
    }
    const flow = flows.get(token);
    if (!flow) return { token, step: { phase: "error", message: "登录已过期，请重试。" } };
    flow.idle.refresh();
    const { step } = flow;
    let message: Action | undefined;
    if (req.action === "start") {
      if (
        step.phase !== "providers" ||
        !step.providers
          .find((p) => p.id === req.provider)
          ?.methods.some((m) => m.type === req.method && m.interactive)
      )
        throw Error("Invalid provider or method");
      message = { action: "start", provider: req.provider, method: req.method };
      flow.step = { phase: "waiting", notices: [] };
    } else if (req.action === "answer") {
      if (typeof req.value !== "string" || req.value.length > 16384) throw Error("Invalid input");
      // A browser callback can finish while a manual code is being submitted.
      if (step.phase === "waiting" && step.prompt && req.seq === step.prompt.seq) {
        if (step.prompt.type === "select" && !step.prompt.options.some((o) => o.id === req.value))
          throw Error("Invalid option");
        message = { action: "answer", seq: req.seq, value: req.value };
        flow.step = { ...step, prompt: undefined };
      }
    } else if (req.action !== "poll") throw Error("Invalid request");
    if (message)
      flow.child.send(message, (err) => {
        if (err && flow.step.phase === "waiting")
          flow.step = { phase: "error", message: "登录已中断，请重试。" };
      });
    return { token, step: flow.step };
  }
  return {
    request,
    async close() {
      for (const key of flows.keys()) cancel(key);
      await Promise.all(children);
    },
  };
}
