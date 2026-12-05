# WorldSplice

WorldSplice 把可交互的 Three.js 世界、能编辑世界源码的 Pi Agent，以及逐帧渲染采集放在同一个工作区。你可以在浏览器里试玩场景，让 Agent 修改玩法，再从同一相机导出颜色、深度、法线等通道，检查改动或用作渲染器输入。

![WorldSplice 工作台中的 dark-souls 第三人称场景与 Agent 对话，右侧同步显示深度、法线、语义、运动矢量、实体框和骨架](media/demo5.gif)

上图是一个已创建的世界。首次运行可以用仓库自带的落球模板走通预览和采集流程。

## Windows 桌面版

在 Windows x64 上打开免安装目录中的 **WorldSplice.exe**。分发时请保留整个 `win-unpacked` 目录。应用自带 Node 24、Pi、联网扩展和 Skills。启动后点击「打开世界」，选择具体的世界目录，例如 `D:\Games\dark-souls`。工作区只加载该世界。点击「创建世界」先在卡片中填写文件夹名称，点击「选择位置」指定父目录，核对完整路径后继续填写描述或附加参考素材。最终提交才新建文件夹，遇到同名目录会提示重新选择。不同世界可以分散在不同磁盘，同名世界通过完整路径区分。「打开示例」提供可编辑的落球世界。点击侧栏「切换世界」或按 Ctrl+Shift+O 返回首页。

桌面端在用户目录 `~/.worldsplice/` 保存用户级数据。Windows 默认位置是 `%USERPROFILE%\.worldsplice`，可用 `WORLDSPLICE_HOME` 覆盖。`recent-worlds.json` 按打开顺序保存最近 30 个世界的绝对路径，打开或创建世界成功时立即保存。点击「切换世界」会先读盘、合并当前世界并置顶，再返回首页重新读取历史。首页在记录文件变化或窗口重新获得焦点时刷新，跳过当前不可用的目录。`desktop.log` 保存桌面日志。新工作区的会话与工具记录位于 `harness-data/`，世界源码、资产和修订留在选定目录。已有库的记录通过相邻的 `harness-data` 或旧桌面库配置定位。升级后从首页打开一次具体世界即可加入历史。Electron 的浏览器缓存沿用系统应用数据目录。

世界文件夹需符合引擎的 ID 规则（小写字母或数字开头，可包含连字符和下划线，最长 64 个字符），父目录可含空格和中文。支持已发布修订的世界和带 `WORLD.md` 与 `state.json` 的旧世界。浏览器开发继续沿用世界库设置。显式设置 `WORLDSPLICE_DATA_HOME` 的旧式启动保留库模式。

新建世界或首次对未配置的世界使用 Agent 或终端时，桌面版会配置 Windows 工作区工具，首次配置可能需要联网获取 Python 与 Pillow。已有世界的沙箱权限与运行环境沿用原有设置。开发库的用户数据、会话和模型凭据均不随程序分发。

重复启动会聚焦工作区。Proxy 监视页在独立窗口中打开。关闭主窗口会退出应用，运行任务或推流期间会先提示。桌面菜单可定位运行日志。该版本为未签名的目录包，更新时请退出后替换程序目录。

## 全局模型

点击桌面首页右上角或聊天区底部的「更换模型」，按模型名或提供方搜索，选择后点击「切换」。WorldSplice 调用 Pi 的模型列表和切换接口。所有世界共用当前提供方与模型，正在进行的回复继续使用原模型，下次请求采用新选择。Pi 终端的 `/model` 也更新同一份选择。

配置保存在 `~/.worldsplice/pi/`，可从卡片点击「配置目录」打开。Pi 将当前选择写入 `settings.json` 的 `defaultProvider` 与 `defaultModel`，自定义提供方和模型按 Pi 原格式配置在 `models.json`，`/login` 的凭据由 Pi 管理在 `auth.json` 中。初次使用时，在首页或世界对话中点击「更换模型 → 添加提供方」，选择提供方后按 Pi 提示通过浏览器授权、设备码或 API Key 登录。可用方式由提供方决定。关闭卡片会中止未完成的授权。保存凭据后会刷新该提供方的模型，已有默认选择保持不变，点击「切换」可更改。API Key 已保存仅表示 Pi 已接收凭据，实际调用仍取决于密钥与账号权限。终端也可使用 `/login`。从旧版升级时，可以退出程序后手动迁入选定的可信 Pi 配置，或重新登录。应用会忽略旧世界下的模型选择及 `PI_CODING_AGENT_DIR` 覆盖。会话、世界记忆和源码保持独立。需要隔离测试时用 `WORLDSPLICE_HOME` 指向临时用户目录。

## 从源码构建

以下命令适用于 Windows PowerShell。需要 Git、Node.js 24、npm 和支持 WebGL 2 的浏览器。默认的离线采集使用本机 Microsoft Edge。

```powershell
git clone https://github.com/baiyeweiguang/WorldSplice.git
cd WorldSplice
npm.cmd --prefix WorldAgent/pi ci --ignore-scripts
npm.cmd --prefix WorldAgent/pi run build:offline
npm.cmd --prefix WorldAgent/skills/reference-to-world ci --ignore-scripts
npm.cmd --prefix WorldEngine ci
```

完成上述依赖安装后，在仓库根目录运行以下命令。桌面开发模式也从首页选择具体世界。构建命令会准备固定版本的联网扩展，并将 WorldEngine、Pi 和 Skills 一起打包到仓库根目录的 `release/win-unpacked/`。入口为 `release/win-unpacked/WorldSplice.exe`。桌面开发和依赖准备使用 `WorldEngine/.cache/`。

```powershell
npm.cmd --prefix WorldEngine run desktop:dev
npm.cmd --prefix WorldEngine run desktop:pack
```

模型卡片可在打包后通过 `node WorldEngine/test/desktop-login.mjs` 验收，使用临时配置和本机模拟提供方，会占用 Pi 授权回调端口。

打包后可运行 `npm.cmd --prefix WorldEngine run desktop:test`。此测试使用临时世界库，实际启动 EXE 并验证预览、监视窗口、终端和退出。默认使用隔离的模型配置验证切换。设置 `DESKTOP_TEST_MODEL=1` 会在对话验收中调用用户的全局模型，设置 `DESKTOP_TEST_CREATE=1` 会从界面创建一个参考网页的测试世界。

## 浏览器开发

在仓库根目录创建落球世界并启动预览。打开终端输出的本地地址，在世界列表中选择 `falling-ball`，即可看到橙色小球落向地面。

```powershell
npm.cmd --prefix WorldEngine run world -- init --id falling-ball --world ../worlds/falling-ball --template falling-ball
npm.cmd --prefix WorldEngine run dev
```

新世界的入口是 `worlds/falling-ball/game/client.ts`。这个模板定义了球、地面和重力更新逻辑。要通过网页里的 Agent 编辑该世界，先在管理员 PowerShell 中从仓库根目录运行 `.\WorldEngine\native\setup-world.ps1 -World falling-ball`，再打开网页聊天；首次登录可输入 `/login`。

## 用网页创建世界

在浏览器的「创建世界」描述中粘贴公开的 HTTP 或 HTTPS 链接，可以指定要还原的段落或示例。WorldAgent 先读取原网页，遇到旧地址时尝试查找并核实官方新页面，再把拟还原的布局、实体、交互和验收条件放进确认框。选择「确认按此方案继续」后，宿主将显示的设计稿和用户原话保存到 `WORLD.md`。可以自定义回答调整范围，也可以暂缓，稍后在同一世界的对话中补充资料。想先评审设计时，在描述中注明「这次只完善 WORLD.md」。仅输入文字时沿用原有创建流程。

联网使用 Pi 的 `pi-web-access` 扩展，配置位于 `~/.worldsplice/pi/web-search.json`。若代理使用虚拟 IP，按实际配置的代理地址和虚拟地址范围设置 `proxy` 和 `ssrf.allowRanges`，重启会话生效。普通网络无需设置。请只提供可公开分享的链接，登录页或缺少正文的页面可能需要补充截图。

## 用图片或视频创建和修改世界

在启动预览前，连接支持素材上传的 MAVE Observations 服务。远端部署可通过 SSH 转发到本机。默认 MCP 地址为 `http://127.0.0.1:8100/mcp`，其他地址可通过 `WORLDSPLICE_OBSERVATIONS_MCP` 配置。Pi 需要能读取图片的模型。服务端适配和观测工具见 [reference-to-world](WorldAgent/skills/reference-to-world/SKILL.md)。

- 点「创建世界」并选择一张参考图或一段视频。可补充要还原的物体和交互。提交后，界面显示上传、推理和校验进度，观测就绪后进入新世界对话。
- 在已有世界的聊天框选择资料并描述修改目标。「按描述增改」用于添加或调整指定物体。「整体重建」让 Agent 按参考资料重新搭建场景。发布后可通过世界修订历史恢复之前的版本。
- 每次接受一个文件，最大 2 GiB。支持 PNG、JPEG、WebP 和 MP4、MOV、MKV、AVI、WebM。提交会把文件发送到配置的观测服务，校验后的观测包保存在世界的 `output/observations/`。处理阶段可以取消并重新提交。图片使用单视角，视频默认提取最多 16 个关键帧。

## 坐标转换

[coordinates](WorldEngine/src/coordinates/index.ts) 是引擎与 skill 共用的纯 TypeScript 模块。矩阵按列存储，作用于列向量，`aToB` 将 A 系的坐标转换到 B 系。刚体变换要求两系均为右手系且单位一致。外部行矩阵用 `rigidFromRows` 导入，列矩阵在输入边界用 `assertRigid` 校验。点携带平移，方向只旋转。例如把物体上的点表示在另一个实体的局部坐标系中，可用 `transformPoint(betweenFrames(objectToWorld, entityToWorld), localPoint)`。

`openCVViewToGraphicsPose` 和 `graphicsPoseToOpenCVView` 在 OpenCV 外参与图形相机位姿之间双向转换，世界坐标保持不变。针对无畸变针孔相机，每个视角创建一次 `pixelMapping(camera)`，用 `pixelToWorld(u, v, z)` 和 `worldToPixel(point)` 双向转换。像素中心为整数，原点在左上角，深度为沿相机前向的正 Z 距离。相机平面及其后方的点返回 `null`，视口外的投影保留连续坐标。Three.js 相机由 [calibrated-camera](WorldEngine/src/calibrated-camera.ts) 使用同一投影矩阵构造。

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
