<img src="WorldEngine/src/browser/public/worldsplice.svg" width="52" height="52" alt="WorldSplice">

# WorldSplice

**用对话搭建一个可以走进去的 3D 世界。** 描述你想探索的场景，WorldAgent 会用 Three.js 把它做出来。你可以边试玩边提修改，比如把庭院里的桥移近一点，或者让走廊的灯随着脚步亮起。每个世界都保存在自己的文件夹里，下次打开可以接着改。

[下载 Windows 便携版](https://github.com/baiyeweiguang/WorldSplice/releases/latest) · [创建第一个世界](#创建第一个世界) · [反馈问题](https://github.com/baiyeweiguang/WorldSplice/issues)

![在 WorldSplice 中试玩第三人称世界，侧栏可与 WorldAgent 对话，独立窗口同步显示渲染通道](media/demo5.gif)

## 下载与启动

1. 打开 [最新版本](https://github.com/baiyeweiguang/WorldSplice/releases/latest)，在 **Assets** 中下载文件名以 **`windows-x64.zip`** 结尾的便携包。
2. 右键 ZIP，选择 **全部解压**，放到一个你有写入权限的新文件夹。保留解压后的完整目录。
3. 双击 **`WorldSplice.exe`**。想先看看效果，点首页的 **打开示例** 就能试玩落球场景，无需登录。

使用 WorldAgent 编辑前，在解压目录打开 PowerShell，运行一次 `.\WorldSplice.exe --setup-sandbox` 并确认系统授权。官方 SRT 安装器会创建沙箱账户和出站网络过滤规则。配置完成后照常双击应用。已有世界在首次编辑时自动准备本地工具环境。

适用于 Windows x64，随包提供 Pi、Node.js 和世界编辑所需的 Python 工具。当前版本未签名，请从本仓库的 Releases 下载。发布页附有 `.sha256` 校验文件。

<details>
<summary>Ubuntu 24.04 Desktop（amd64）从源码构建</summary>

Linux 桌面版目前处于实机验证阶段。在 Ubuntu 上准备好 Node.js 24 和 npm，从仓库根目录运行以下命令。

```bash
sudo apt install git build-essential bubblewrap socat ripgrep python3-venv python3-pil
npm ci --prefix WorldAgent/pi --ignore-scripts
npm run --prefix WorldAgent/pi build:offline
npm ci --prefix WorldAgent/skills/reference-to-world --ignore-scripts
npm ci --prefix WorldEngine
npm run --prefix WorldEngine desktop:deb
sudo apt install ./release/worldsplice_0.4.0_amd64.deb
```

从应用菜单打开 **WorldSplice**。构建其他版本时，用 `release/` 中实际生成的文件名安装。图片和视频的校准视角采集使用 Playwright Chromium，按需以桌面用户身份运行 `node WorldEngine/node_modules/playwright-core/cli.js install chromium`。

Pi 的文件工具、Bash 和建模脚本通过 Anthropic Sandbox Runtime 和 bubblewrap 执行。应用使用自己的 AppArmor 配置；工作区初始化遇到系统策略限制时，具体原因会写进 `~/.worldsplice/desktop.log`。在已经允许当前进程创建受限用户命名空间的开发环境中，可用 `node --test WorldAgent/pi/packages/sandbox/test/world-isolation.mjs` 单独检查世界之间的隔离。

</details>

## 登录模型

让 WorldAgent 帮你创建或修改世界，需要连接一个模型。首页右上角和世界对话区都有 **更换模型** 入口。

1. 点 **更换模型 → 添加提供方**，搜索你使用的服务。
2. 使用 **OpenAI Codex** 时，选 **浏览器登录 → 打开授权页面**，在浏览器完成授权后返回应用。也可以按提示使用设备码。使用 API Key 时，选对应的提供方，在卡片中输入密钥。
3. 登录后会显示可用模型。选中想用的模型，点 **切换**。已经标为 **当前** 的模型可以直接使用。

登录方式和可用模型由提供方决定，在线服务需要联网及相应的账号权限或额度。一次配置可用于所有世界。

## 创建第一个世界

1. 在首页点 **创建世界**，输入文件夹名，例如 `rain-garden`。点 **选择位置**，选一个已有文件夹作为存放位置，然后点 **继续**。提交描述后，WorldSplice 会在该位置新建 `rain-garden`。
2. 写下场景、视角和一个想体验的交互。可以从这段描述开始。

   > 做一个雨后的庭院。我想用第一人称沿石板路走到池塘边。池塘上有一座木桥，走近桥头时，两侧的灯笼依次亮起。

3. 点 **创建世界**。如果 WorldAgent 询问细节，在对话里确认。场景就绪后，按它给出的操作方式试玩。
4. 回到对话里继续改，比如「桥太窄了，把它加宽一些，保留灯笼亮起的效果」。重新走到桥头就能检查改动。

点 **切换世界** 或按 `Ctrl+Shift+O` 返回首页。可以从最近记录继续，也可以点 **打开世界** 选择具体的世界文件夹。世界可以分散在不同磁盘。

## 还能怎么玩

- **根据网页搭场景。** 在创建描述中贴上公开链接，说明想还原哪一部分。WorldAgent 会先阅读页面，和你确认范围，再开始搭建。
- **参考图片或视频。** 创建世界或在已有世界对话时，附上素材，用自己的话描述想还原或修改的内容。WorldAgent 可以根据原图或本地抽取的视频帧建模并对照渲染效果。需要深度、语义和相机标定时，可以连接视觉观测服务。服务不可用时，在聊天中选择仅用画面继续即可。默认地址是 `http://127.0.0.1:8100/mcp`，可用 `WORLDSPLICE_OBSERVATIONS_MCP` 设置。[观测服务安装与连接](WorldAgent/skills/reference-to-world/server/README.md)
- **查看渲染通道。** 开启 **渲染Proxy推流**，在监视窗口查看同一视角下的深度、法线、语义、实体框和骨架等信息，也可以把这些通道交给外部渲染器。

## 保存与更新

世界源码、资产和修订保存在你选择的世界文件夹里，备份时请复制整个文件夹。最近记录和模型登录信息保存在当前用户的 `.worldsplice` 目录，Windows 对应 `%USERPROFILE%\.worldsplice\`，Ubuntu 对应 `~/.worldsplice/`。分享世界时请保留自己的登录信息，只分享世界文件夹。世界包含可执行代码，请只打开可信来源的项目。

更新时先退出 WorldSplice，把新版解压到新的程序文件夹，再从首页打开原来的世界。建议把世界保存在程序文件夹之外，方便单独备份和更新。
