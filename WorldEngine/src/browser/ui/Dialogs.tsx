import { Attachment } from "./Chat.tsx";
export function Dialogs() {
  return (
    <>
      <dialog id="create-world" aria-labelledby="create-title">
        <form id="create-form">
          <h2 id="create-title">世界描述</h2>
          <textarea aria-labelledby="create-title"
            id="world-description"
            rows={5}
            required
            placeholder="描述你想创建的世界…"
          ></textarea>
          <Attachment id="create-reference" />
          <p id="create-status" role="status"></p>
          <div className="reset-approval-actions">
            <button id="create-cancel" type="button">
              取消
            </button>
            <button id="create-submit" type="submit">
              创建世界
            </button>
          </div>
        </form>
      </dialog>
      <dialog id="reset-approval" aria-labelledby="reset-approval-title">
        <form method="dialog">
          <h2 id="reset-approval-title">允许 Agent 重置世界？</h2>
          <p id="reset-approval-scope"></p>
          <p id="reset-approval-reason"></p>
          <div className="reset-approval-actions">
            <button value="decline">拒绝</button>
            <button value="approve">批准重置</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
