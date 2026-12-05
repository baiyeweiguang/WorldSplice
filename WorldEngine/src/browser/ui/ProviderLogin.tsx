import { useState, useRef, useEffect } from "react";
import { ArrowLeft, ArrowUpRight, Copy, Check, Search, X, ChevronRight, KeyRound, Globe } from "lucide-react";
import type {
  Method,
  LoginRequest,
  Snapshot,
  Action,
  Notice,
  Provider,
  Step,
} from "../../shared/provider-login.ts";

async function request(req: LoginRequest): Promise<Snapshot> {
  if (location.protocol === "file:") return window.piModels!.login(req);
  const res = await fetch(new URL("api/worlds/settings/models/login", location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
    redirect: "error",
    keepalive: req.action === "cancel",
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw Error();
  return res.json();
}
function release(token?: string) {
  if (token) void request({ action: "cancel", token }).catch(() => {});
}
const translations: Record<string, string> = {
  "A browser window should open. Complete login to finish.": "请在浏览器中完成授权，此处会自动更新。",
  "Complete login in your browser, or paste the authorization code / redirect URL here:":
    "未自动返回时，可粘贴授权码或回调地址",
  "Browser login (default)": "浏览器登录",
  "Device code login (headless)": "设备码登录",
  "Sign in with browser (recommended)": "浏览器登录",
  "Sign in with device code (when signing in from another device)": "设备码登录",
  "Continue in your browser.": "请在浏览器中完成授权。",
  "API key (optional)": "API Key（选填）",
};
function tr(s: string) {
  if (/^Select .* login method:|^Sign in to .*:$/i.test(s)) return "选择登录方式";
  if (/^Enter .*API key$/i.test(s)) return "输入 API Key";
  return Object.hasOwn(translations, s) ? translations[s] : s;
}
function CopyButton({ value, label }: { value: string; label: string }) {
  const [msg, set] = useState("");
  return (
    <button
      title={label}
      aria-label={label}
      onClick={() =>
        navigator.clipboard.writeText(value).then(
          () => set("已复制"),
          () => set("复制失败"),
        )
      }
    >
      {msg === "已复制" ? <Check size={14} /> : <Copy size={14} />}
      <small aria-live="polite">{msg}</small>
    </button>
  );
}
function Link({
  url,
  label,
  copy = false,
  open = true,
}: {
  url: string;
  label?: string;
  copy?: boolean;
  open?: boolean;
}) {
  const u = URL.canParse(url) ? new URL(url) : undefined;
  if (!u || !["http:", "https:"].includes(u.protocol) || u.username || u.password)
    return <p role="alert">授权地址无效。</p>;
  return (
    <div className={"pl-link" + (copy ? " pl-action" : "")}>
      {open ? (
        <a target="_blank" rel="noreferrer noopener" href={u.href}>
          {label || "打开授权页面"}
          <ArrowUpRight size={14} />
        </a>
      ) : (
        <span>{u.href}</span>
      )}
      {copy && <CopyButton label="复制链接" value={u.href} />}
      {open && <small>{u.host}</small>}
    </div>
  );
}
function Message({ n }: { n: Notice }) {
  switch (n.type) {
    case "auth_url":
      return (
        <div>
          {n.instructions && <p>{tr(n.instructions)}</p>}
          <Link url={n.url} copy />
        </div>
      );
    case "device_code":
      return (
        <div>
          <p>在授权页面输入设备码</p>
          <div className="pl-code">
            <code>{n.userCode}</code>
            {n.copyCodeOnConfirm !== false && <CopyButton value={n.userCode} label="复制设备码" />}
          </div>
          <Link url={n.verificationUri} open={n.openBrowserOnConfirm !== false} copy />
        </div>
      );
    case "info":
      return (
        <div>
          <p>{tr(n.message)}</p>
          {n.links?.map((l, i) => (
            <Link key={i} {...l} />
          ))}
        </div>
      );
    case "progress":
      return <p role="status">{tr(n.message)}</p>;
  }
}
const label = (m: Provider["methods"][number]) =>
  !m.interactive ? "外部配置" : m.type === "oauth" ? "账号授权" : "API Key";
type Props = { back(): void; close(): void; done(provider: Provider, warning?: string): void };
export function ProviderLogin({ back, close, done }: Props) {
  const [manual, showManual] = useState(false);
  const [step, setStep] = useState<Step>({ phase: "loading" });
  const [provider, select] = useState<Provider>(),
    [method, setMethod] = useState<Method>(),
    [filter, search] = useState("");
  const [attempt, restart] = useState(0),
    [submitting, lock] = useState(false);
  const send = useRef<(a: Action) => void>(() => {});
  const finish = useRef((warning?: string) => {});
  finish.current = (warning) => {
    if (provider) done(provider, warning);
  };
  useEffect(() => {
    let active = true,
      epoch = 0,
      token: string | undefined,
      timer: number | undefined;
    function dispose() {
      active = false;
      clearTimeout(timer);
      release(token);
      token = undefined;
    }
    async function run(req: LoginRequest) {
      clearTimeout(timer);
      const revision = ++epoch;
      try {
        const snap = await request(req);
        if (!active || epoch !== revision) {
          if (req.action === "open") release(snap.token);
          return;
        }
        token = snap.token;
        const s = snap.step;
        setStep(s);
        lock(false);
        if (s.phase === "done") {
          finish.current(s.warning);
          return;
        }
        if (s.phase !== "error")
          timer = window.setTimeout(
            () => void run({ action: "poll", token: snap.token }),
            s.phase === "providers" ? 20000 : 400,
          );
      } catch {
        if (active && epoch === revision) {
          setStep({ phase: "error", message: "与 Pi 的连接已中断，请重新连接。" });
          lock(false);
        }
      }
    }
    send.current = (a) => {
      if (token && active) {
        lock(true);
        void run({ ...a, token });
      }
    };
    void run({ action: "open" });
    window.addEventListener("pagehide", dispose);
    return () => {
      dispose();
      window.removeEventListener("pagehide", dispose);
    };
  }, [attempt]);
  function reset() {
    showManual(false);
    select(undefined);
    setMethod(undefined);
    lock(false);
    setStep({ phase: "loading" });
    restart((n) => n + 1);
  }
  function start(p: Provider, m: Provider["methods"][number]) {
    setMethod(m.type);
    if (m.interactive) send.current({ action: "start", provider: p.id, method: m.type });
  }
  const prompt = step.phase === "waiting" ? step.prompt : undefined;
  function answer(value: string) {
    if (prompt && !submitting) send.current({ action: "answer", seq: prompt.seq, value });
  }
  const list =
    step.phase === "providers"
      ? step.providers.filter((p) =>
          (p.id + " " + p.name).toLowerCase().includes(filter.toLowerCase().trim()),
        )
      : [];
  const chosen = provider?.methods.find((m) => m.type === method);
  return (
    <>
      <div className="mc-top pl-head">
        <button
          aria-label={provider ? "返回提供方列表" : "返回模型列表"}
          onClick={provider ? reset : back}
          disabled={step.phase === "saved"}
        >
          <ArrowLeft size={16} />
        </button>
        <h2 id="model-title">{provider?.name ?? "添加提供方"}</h2>
        <button aria-label="关闭" onClick={close}>
          <X size={16} />
        </button>
      </div>
      {!provider && ["loading", "providers"].includes(step.phase) && (
        <>
          <label className="mc-search">
            <Search size={15} />
            <input
              autoFocus
              value={filter}
              onChange={(e) => search(e.target.value)}
              aria-label="搜索提供方"
              placeholder="搜索提供方"
            />
          </label>
          <div className="mc-list">
            {!list.length && (
              <p role="status">{step.phase === "loading" ? "正在读取提供方…" : "没有匹配的提供方。"}</p>
            )}
            {list.map((p) => (
              <button
                key={p.id}
                data-provider={p.id}
                className="mc-option pl-provider"
                onClick={() => {
                  select(p);
                  if (p.methods.length === 1) start(p, p.methods[0]);
                }}
              >
                <span>
                  {p.name}
                  {p.configured && <small>已配置</small>}
                </span>
                <small>{p.methods.map(label).join(" · ")}</small>
                <ChevronRight size={13} />
              </button>
            ))}
          </div>
        </>
      )}
      <div className="pl-body">
        {provider &&
          step.phase === "providers" &&
          (!chosen ? (
            <>
              <p>选择登录方式</p>
              {provider.methods.map((m) => (
                <button key={m.type} className="mc-option pl-choice" onClick={() => start(provider, m)}>
                  {m.type === "oauth" ? <Globe size={16} /> : <KeyRound size={16} />}
                  <span>
                    {label(m)}
                    <small>{m.label}</small>
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))}
            </>
          ) : chosen.interactive ? (
            <p>正在连接…</p>
          ) : (
            <p>请在外部配置 {chosen.label}，完成后重新打开模型列表。</p>
          ))}
        {step.phase === "waiting" && (
          <>
            {step.notices.map((n, i) => (
              <Message n={n} key={n.type + i} />
            ))}
            {!prompt && (
              <p role="status">
                {step.notices.some((n) => n.type === "auth_url" || n.type === "device_code")
                  ? "等待授权…"
                  : "正在连接… "}
              </p>
            )}
            {prompt &&
              (prompt.type === "select" ? (
                <>
                  <p>{tr(prompt.message)}</p>
                  {prompt.options.map((o) => (
                    <button
                      className="mc-option pl-choice"
                      disabled={submitting}
                      onClick={() => answer(o.id)}
                      key={o.id}
                    >
                      <span>
                        {tr(o.label)}
                        {o.description && <small>{tr(o.description)}</small>}
                      </span>
                      <ChevronRight size={14} />
                    </button>
                  ))}
                </>
              ) : prompt.type === "manual_code" && /or paste/i.test(prompt.message) && !manual ? (
                <button aria-expanded={false} className="pl-manual" onClick={() => showManual(true)}>
                  <ChevronRight size={13} />
                  手动输入授权码
                </button>
              ) : (
                <form
                  autoComplete="off"
                  key={prompt.seq}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const input = e.currentTarget.querySelector("input")!;
                    if (input.required && !input.value.trim()) {
                      input.focus();
                      return;
                    }
                    answer(input.value);
                    input.value = "";
                  }}
                >
                  <label htmlFor="pl-value">{tr(prompt.message)}</label>
                  <div className="mc-search">
                    <input
                      id="pl-value"
                      autoFocus
                      type={prompt.type === "text" ? "text" : "password"}
                      required={prompt.type !== "text" && !/optional/i.test(prompt.message)}
                      maxLength={16384}
                      placeholder={prompt.placeholder}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </div>
                  <button type="submit" className="mc-apply" disabled={submitting}>
                    继续
                  </button>
                </form>
              ))}
          </>
        )}
        {step.phase === "error" && (
          <>
            <p role="alert">{step.message}</p>
            <button onClick={reset}>重新连接</button>
          </>
        )}
        {step.phase === "saved" && <p role="status">凭据已保存，正在刷新模型…</p>}
      </div>
    </>
  );
}
