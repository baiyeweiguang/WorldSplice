# WorldSplice

WorldSplice 把可交互的 Three.js 世界、能编辑世界源码的 Pi Agent，以及逐帧渲染采集放在同一个工作区。你可以在浏览器里试玩场景，让 Agent 修改玩法，再从同一相机导出颜色、深度、法线等通道，检查改动或用作渲染器输入。

![WorldSplice 演示：左侧是可游玩的第一人称场景和 Agent 对话，右侧同步显示 RGB、深度、法线、语义和运动矢量等通道](media/demo5.gif)

上图是一个已创建的世界。首次运行可以用仓库自带的落球模板走通预览和采集流程。

## 快速开始

以下命令适用于 Windows PowerShell。需要 Git、Node.js 24、npm 和支持 WebGL 2 的浏览器。默认的离线采集使用本机 Microsoft Edge。

```powershell
git clone https://github.com/baiyeweiguang/WorldSplice.git
cd WorldSplice
npm.cmd --prefix WorldAgent/pi ci --ignore-scripts
npm.cmd --prefix WorldAgent/pi run build:offline
npm.cmd --prefix WorldAgent/skills/reference-to-world ci --ignore-scripts
npm.cmd --prefix WorldEngine ci
```

在仓库根目录创建落球世界并启动预览。打开终端输出的本地地址，在世界列表中选择 `falling-ball`，即可看到橙色小球落向地面。

```powershell
npm.cmd --prefix WorldEngine run world -- init --id falling-ball --world ../worlds/falling-ball --template falling-ball
npm.cmd --prefix WorldEngine run dev
```

新世界的入口是 `worlds/falling-ball/game/client.ts`。这个模板定义了球、地面和重力更新逻辑。要通过网页里的 Agent 编辑该世界，先在管理员 PowerShell 中从仓库根目录运行 `.\WorldEngine\native\setup-world.ps1 -World falling-ball`，再打开网页聊天；首次登录可输入 `/login`。

## 用图片或视频创建和修改世界

在启动预览前，连接支持素材上传的 MAVE Observations 服务。远端部署可通过 SSH 转发到本机。默认 MCP 地址为 `http://127.0.0.1:8100/mcp`，其他地址可通过 `WORLDSPLICE_OBSERVATIONS_MCP` 配置。Pi 需要能读取图片的模型。要复用已有 Pi 配置，可在启动预览的 PowerShell 中将 `PI_CODING_AGENT_DIR` 设为该配置目录的绝对路径。服务端适配和观测工具见 [reference-to-world](WorldAgent/skills/reference-to-world/SKILL.md)。

- 点「创建世界」并选择一张参考图或一段视频。可补充要还原的物体和交互。提交后，界面显示上传、推理和校验进度，观测就绪后进入新世界对话。
- 在已有世界的聊天框选择资料并描述修改目标。「按描述增改」用于添加或调整指定物体。「整体重建」让 Agent 按参考资料重新搭建场景。发布后可通过世界修订历史恢复之前的版本。
- 每次接受一个文件，最大 2 GiB。支持 PNG、JPEG、WebP 和 MP4、MOV、MKV、AVI、WebM。提交会把文件发送到配置的观测服务，校验后的观测包保存在世界的 `output/observations/`。处理阶段可以取消并重新提交。图片使用单视角，视频默认提取最多 16 个关键帧。

## 导出两帧 G-Buffer

另开一个 PowerShell，在仓库根目录运行下面的命令。引擎以固定的 60 Hz 推进模拟，从同一视角采集基色、深度、金属度、法线和粗糙度。`--images` 还会为每个采样时刻保存场景 RGB 和白模 PNG，方便对照查看。

```powershell
npm.cmd --prefix WorldEngine run capture -- --world ../worlds/falling-ball --out ../worlds/falling-ball/output/first --frames 2 --images
```

打开 `worlds/falling-ball/output/first/manifest.json` 可以查看每帧对应的模拟 tick、文件路径和校验值。再次采集时，为 `--out` 指定一个新目录。

## 仓库结构

| 模块 | 职责 |
| --- | --- |
| [WorldEngine](WorldEngine/) | 加载已发布的世界修订，驱动浏览器预览与模拟，提供离线采集、实时 G-Buffer 和渲染器接口。 |
| [WorldAgent](WorldAgent/) | 基于 Pi 的世界编辑 Agent。可以读取场景源码、查询运行状态、提交修改，并维护世界设计和源码索引。 |
| [WorldGame](WorldGame/) | 提供创建世界时复制到工作区的游戏源码，包括落球模板和带有碰撞、玩家控制及投射物逻辑的 Rapier 预设。 |
