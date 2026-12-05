import { Attachment } from "./Chat.tsx";
export function Dialogs() {
  return (
    <>
      <dialog id="create-world" aria-labelledby="create-title">
        <form id="create-form">
          <h2 id="create-title">创建新世界</h2>
          <label htmlFor="world-description">世界描述</label>
          <textarea
            id="world-description"
            rows={5}
            required
            placeholder="例如：一座山间驿站，玩家沿溪流寻找三座废弃的水车。"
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
      <dialog id="root-dialog" aria-labelledby="root-title">
        <form id="root-form">
          <h2 id="root-title">世界根目录</h2>
          <label htmlFor="root-path">本机绝对路径</label>
          <input id="root-path" type="text" required />
          <p>保存后显示此目录下的世界。已有世界保留在原位置。</p>
          <p id="root-error" role="alert"></p>
          <div className="reset-approval-actions">
            <button id="root-cancel" type="button">
              取消
            </button>
            <button type="submit">保存</button>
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
