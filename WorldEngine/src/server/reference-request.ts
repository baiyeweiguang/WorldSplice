export type PreparedReference = { id: string; kind: string; dir: string };
export type Scope = "create" | "edit" | "rebuild";
export function referencePrompt(reference: PreparedReference, scope: Scope) {
  const action = {
    create: "在新世界中还原参考场景，优先建立可编辑的空间布局与主要物体，支持漫游，并按描述添加交互。",
    edit: "按用户描述局部增改。先定位目标实体和支撑面，利用共有地标对齐位置、朝向与尺度。保留无关物体、实体 ID、材质、交互和控制。只有用户明确要求整体重建时才扩大范围。目标或范围有歧义时先询问。",
    rebuild:
      "用户已明确选择整体重建。以参考为依据重新构建整个场景，按描述保留指定内容。通过新修订发布，使旧版本可以撤销恢复。",
  }[scope];
  const label = { create: "创建世界", edit: "按描述增改", rebuild: "整体重建" }[scope];
  const media = reference.kind === "image" ? "图片" : "视频";
  return (
    "\n\n参考" +
    media +
    " · " +
    label +
    " · " +
    reference.id +
    "\n\n[WorldSplice reference] " +
    JSON.stringify({
      scope,
      kind: reference.kind,
      id: reference.id,
      package: "output/observations/" + reference.id,
      workflow:
        action +
        " 读取 reference-to-world 和 world-state Skills。对该本地观测包运行 inspect，查看参考图并测量区域。根据证据建模、注册实体，在坐标对齐时通过标定采集与逐实体评分迭代，保存最佳有效稿并用 world_patch 发布。单图的遮挡区域属于推断。记录来源及对齐方法，参考约束仅用于本次任务。",
    })
  );
}
