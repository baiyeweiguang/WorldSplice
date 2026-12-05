import { ProviderLogin } from "./ProviderLogin";
import type { LoginRequest, Provider, Snapshot } from "../../shared/provider-login.ts";
import { useRef, useState } from "react";
import { Check, Plus, Layers2, Search, X, FolderOpen } from "lucide-react";
import "./model-card.css";
type Model = { provider: string; id: string; name?: string };
type Catalog = { current?: Model; models: Model[] };
declare global {
  interface Window {
    piModels?: {
      login(request: LoginRequest): Promise<Snapshot>;
      card(choice?: Model): Promise<Catalog>;
      folder(): Promise<string>;
    };
  }
}
const equal = (a?: Model, b?: Model) => a?.provider === b?.provider && a?.id === b?.id;
async function catalog(choice?: Model): Promise<Catalog> {
  const pick = choice ? { provider: choice.provider, id: choice.id } : undefined;
  if (location.protocol === "file:") return window.piModels!.card(pick);
  const res = await fetch(
    new URL("api/worlds/settings/models", location.href),
    pick
      ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pick) }
      : { cache: "no-store" },
  );
  if (!res.ok) throw Error();
  return res.json();
}
export function ModelCard({ home = false }: { home?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null),
    generation = useRef(0);
  const [data, setData] = useState<Catalog>(),
    [pending, set] = useState<Model>(),
    [filter, search] = useState(""),
    [saving, save] = useState(false),
    [error, fail] = useState("");
  const [adding, add] = useState(false),
    [status, notify] = useState("");
  async function refresh(connected?: Provider, warning?: string) {
    const id = ++generation.current;
    search("");
    notify(connected ? connected.name + " 凭据已保存。" + (warning ?? "") : "");
    fail("");
    setData(undefined);
    set(undefined);
    try {
      const r = await catalog();
      if (id === generation.current) {
        setData(r);
        set(r.current);
        if (connected) {
          if (r.models.some((m) => m.provider === connected.id)) search(connected.id);
          else notify(connected.name + " 凭据已保存，暂无可用模型。" + (warning ?? ""));
          window.dispatchEvent(new CustomEvent("model-changed", { detail: r.current }));
        }
      }
    } catch {
      if (id === generation.current) fail("无法读取模型，请检查 Pi 配置后重试。");
    }
  }
  function open() {
    dialog.current?.showModal();
    dialog.current?.querySelector("input")?.focus();
    void refresh();
  }
  const close = () => dialog.current?.close();
  async function apply() {
    if (!pending || saving) return;
    save(true);
    fail("");
    try {
      const r = await catalog(pending);
      if (!equal(r.current, pending)) throw Error();
      setData(r);
      window.dispatchEvent(new CustomEvent("model-changed", { detail: r.current }));
      close();
    } catch {
      fail("切换失败，请检查登录状态和模型配置。");
    } finally {
      save(false);
    }
  }
  const models = (data?.models ?? []).filter((m) =>
    [m.provider, m.name, m.id].join(" ").toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const providers = [...new Set(models.map((m) => m.provider))];
  return (
    <>
      <button
        className={"model-trigger" + (home ? " model-home" : "")}
        aria-label="更换模型"
        type="button"
        aria-haspopup="dialog"
        onClick={open}
      >
        <Layers2 size={14} />
        更换模型
      </button>
      <dialog
        id="model-card"
        ref={dialog}
        aria-labelledby="model-title"
        onClose={() => {
          generation.current++;
          add(false);
        }}
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        {adding ? (
          <ProviderLogin
            close={close}
            back={() => {
              add(false);
              void refresh();
            }}
            done={(p, w) => {
              add(false);
              void refresh(p, w);
            }}
          />
        ) : (
          <>
            <div className="mc-top">
              <h2 id="model-title">更换模型</h2>
              <button type="button" aria-label="关闭" disabled={saving} onClick={close}>
                <X size={16} />
              </button>
            </div>
            <div className="mc-summary">
              <p>所有世界共用</p>
              <button onClick={() => add(true)} disabled={saving}>
                <Plus size={14} />
                添加提供方
              </button>
            </div>
            {status && (
              <p className="mc-status" role="status">
                {status}
              </p>
            )}
            <label className="mc-search">
              <Search size={16} />
              <input
                aria-label="搜索模型"
                placeholder="搜索模型或提供方"
                value={filter}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <div className="mc-list" role="group" aria-label="可用模型">
              {!data && !error && <p role="status">正在读取 Pi 模型…</p>}
              {data && !models.length && (
                <p>{data.models.length ? "没有匹配的模型。" : "添加提供方后，即可选择模型。"}</p>
              )}
              {providers.map((provider) => (
                <div key={provider}>
                  <h3>{provider}</h3>
                  {models
                    .filter((m) => m.provider === provider)
                    .map((m) => (
                      <button
                        className="mc-option"
                        key={m.id}
                        type="button"
                        title={m.name}
                        aria-pressed={equal(m, pending)}
                        disabled={saving}
                        onClick={() => set(m)}
                      >
                        <span>{m.id}</span>
                        {equal(m, data?.current) && <small>当前</small>}
                        {equal(m, pending) && <Check size={15} />}
                      </button>
                    ))}
                </div>
              ))}
            </div>
            {error && (
              <p role="alert">
                {error} <button onClick={() => refresh()}>重试</button>
              </p>
            )}
            <div className="mc-foot">
              {window.piModels ? (
                <button
                  title="~/.worldsplice/pi/"
                  onClick={() =>
                    window
                      .piModels!.folder()
                      .then((msg) => {
                        if (msg) fail("无法打开配置目录。");
                      })
                      .catch(() => fail("无法打开配置目录。"))
                  }
                >
                  <FolderOpen size={14} />
                  配置目录
                </button>
              ) : (
                <small>~/.worldsplice/pi/</small>
              )}
              <button onClick={close} disabled={saving}>
                取消
              </button>
              <button
                className="mc-apply"
                disabled={saving || !pending || equal(data?.current, pending)}
                onClick={apply}
              >
                {saving ? "切换中…" : "切换"}
              </button>
            </div>
          </>
        )}
      </dialog>
    </>
  );
}
