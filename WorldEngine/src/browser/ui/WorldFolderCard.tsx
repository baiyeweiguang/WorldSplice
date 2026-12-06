import { useRef, useState } from "react";
import { Folder, FolderOpen, X } from "lucide-react";
import { folderError } from "../../world/folder-name.ts";
import "./world-folder.css";
declare global {
  interface Window {
    worldFolder?: {
      separator: string;
      choose(): Promise<{ path?: string; error?: string }>;
      begin(parent: string, name: string): Promise<string | undefined>;
    };
  }
}
export function showWorldFolder() {
  const dialog = document.querySelector<HTMLDialogElement>("#world-folder");
  if (!dialog || !window.worldFolder) return;
  dialog.showModal();
  dialog.querySelector("input")?.focus();
}
export function WorldFolderCard() {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(""),
    [parent, setParent] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const invalid = name ? folderError(name) : "";
  const separator = window.worldFolder?.separator ?? "/";
  const path = parent && name && !invalid ? (parent.endsWith(separator) ? parent : parent + separator) + name : "";
  const close = () => ref.current?.close();
  async function choose() {
    setBusy(true);
    try {
      const result = await window.worldFolder!.choose();
      if (result.path) setParent(result.path);
      setError(result.error || "");
    } catch {
      setError("无法打开文件夹选择器，请重试。");
    } finally {
      setBusy(false);
    }
  }
  async function begin() {
    if (!path || busy) return;
    setBusy(true);
    try {
      setError((await window.worldFolder!.begin(parent, name)) || "");
    } catch {
      setError("无法使用这个位置，请重新选择。");
    } finally {
      setBusy(false);
    }
  }
  if (!window.worldFolder) return null;
  return (
    <dialog
      id="world-folder"
      ref={ref}
      aria-labelledby="wf-heading"
      aria-describedby="wf-intro"
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
      onClose={() => {
        setName("");
        setParent("");
        setError("");
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void begin();
        }}
      >
        <div className="wf-head">
          <h2 id="wf-heading">创建世界</h2>
          <button type="button" aria-label="关闭" disabled={busy} onClick={close}>
            <X size={16} />
          </button>
        </div>
        <p id="wf-intro">为世界新建一个文件夹，用来保存场景、素材和编辑记录。</p>
        <label htmlFor="wf-name">文件夹名称</label>
        <div className="wf-input">
          <Folder size={16} />
          <input
            id="wf-name"
            value={name}
            placeholder="例如 dark-souls"
            spellCheck={false}
            autoComplete="off"
            aria-invalid={!!invalid}
            onChange={(e) => {
              setName(e.target.value);
              setError("");
            }}
            disabled={busy}
          />
        </div>
        <label htmlFor="wf-location">存放位置</label>
        <div className="wf-location">
          <span>{path ? "将新建文件夹" : parent ? "已选位置" : "选择一个已有文件夹作为存放位置"}</span>
          {parent && <b title={path || parent}>{path || parent}</b>}
          <button id="wf-location" type="button" disabled={busy} onClick={() => void choose()}>
            <FolderOpen size={14} />
            {parent ? "更改位置" : "选择位置"}
          </button>
        </div>
        {error || invalid ? (
          <p role="alert">{error || invalid}</p>
        ) : (
          <p>下一步填写世界描述，提交后才会创建文件夹。</p>
        )}
        <div className="wf-footer">
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button type="submit" disabled={!path || busy}>
            继续
          </button>
        </div>
      </form>
    </dialog>
  );
}
