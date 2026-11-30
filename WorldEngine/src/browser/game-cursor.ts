/** The shell owns the release shortcut. The browser owns relative mouse input. */
export type GameMode = "explore" | "play" | "edit";

export function installGameCursor(target?:HTMLElement) {
  const hint = document.createElement("div");
  hint.id = "world-cursor-help";
  hint.setAttribute("role", "status");
  hint.style.cssText = "position:fixed;bottom:10px;left:50%;transform:translateX(-50%);z-index:2147483647;" +
    "pointer-events:none;padding:5px 10px;border-radius:5px;background:#13212ce8;color:white;" +
    "font:500 13px/1.4 system-ui,sans-serif;white-space:nowrap";
  hint.hidden = true;
  document.body.append(hint);

  let mode: GameMode = "explore";
  let shortcutDown = false;
  let releaseRequested = false;
  let releasedByShortcut = false;
  const locked=()=>target ? document.pointerLockElement===target : document.pointerLockElement!==null;

  function updateHint() {
    let text = "";
    if (mode !== "edit") {
      if (locked()) text = "按 ~ 键释放鼠标（无需 Shift）";
      else if (releasedByShortcut) text = "鼠标已释放 · 点击游戏画面继续控制";
      else if (mode === "play") text = "鼠标锁定后，按 ~ 键释放（无需 Shift）";
    }
    hint.textContent = text;
    hint.hidden = !text;
  }

  document.addEventListener("pointerlockchange", event => {
    const captured=locked();
    releasedByShortcut = !captured && releaseRequested;
    releaseRequested = false;
    if (releasedByShortcut) {
      // Published Dustfall clients read the reason to distinguish web release from pause.
      Object.assign(event, { detail: { reason: "shortcut" } });
      if(target)target.blur();
      else window.parent.focus();
    }
    if (captured && mode === "edit") document.exitPointerLock();
    updateHint();
  }, true);

  window.addEventListener("keydown", event => {
    if (event.code !== "Backquote" || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
    if (!event.repeat) shortcutDown = false;
    if (!locked() && !shortcutDown) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    shortcutDown = true;
    if (!releaseRequested && locked()) {
      releaseRequested = true;
      document.exitPointerLock();
    }
  }, true);
  window.addEventListener("keyup", event => {
    if (event.code !== "Backquote" || !shortcutDown) return;
    shortcutDown = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  return {
    setMode(next: GameMode) {
      if (mode === next) return;
      mode = next;
      releasedByShortcut = false;
      if (mode !== "play" && locked()) document.exitPointerLock();
      updateHint();
    }
  };
}
