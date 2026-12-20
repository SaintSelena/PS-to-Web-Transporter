# PS to Web Transporter

把 Photoshop 里的图搬到网页 AI 绘图工具的输入区，再把网页生成或下载的图搬回 Photoshop。
**纯手动、本机运行**的中转工具：不自动提交、不自动回填，也不接管网站逻辑。

A local, manual-only bridge between Photoshop and web-based image tools on Windows.

> 当前公开版本：**v1.15.78**（2026-12-18 首次公开）

---

## 📖 图文使用说明（新手推荐先看这个）

**第一次安装、不知道怎么操作按钮？** 请看带大图的逐步说明，从「Chrome + 篡改猴 + 网页脚本 + PS 插件」全部从头讲起，包含 **28 张实拍步骤图**：

### 👉 [打开《PS to Web Transporter 图文使用说明》](docs/使用说明-图片版.md)

内容覆盖：安装前的四项准备 → Chrome 安装篡改猴与用户脚本 → Photoshop 插件安装与首次启动授权 → 从 PS 发图到网页 → 在 AI 网站粘贴上传 → 右键/下载把结果送回 PS → 各个设置项、手动发送方式、局域网模式与日志位置。

> 截图里字号较小的注释可以 **点击图片打开原尺寸大图** 查看。本说明与 [安装与升级指南（文字版）](docs/INSTALL.md) 配合使用。

---

## 下载与安装（普通用户看这里）

**不需要自己编译，也不需要从源码安装。所有可直接使用的安装包都在 GitHub 的 Releases 页面：**

### 👉 [点此打开 Releases 下载页](https://github.com/SaintSelena/PS-to-Web-Transporter/releases/latest)

| 下载文件 | 用途 | 怎么用 |
|---|---|---|
| `PS-to-Web-Transporter-v1.15.78-plugin.zip` | **Photoshop 插件**（已包含本地桥接和启动器） | 退出 Photoshop → 解压到 Photoshop 安装目录的 `Plug-ins` 文件夹 → 重启 Photoshop |
| `PS-to-Web-Transporter-v1.15.78.user.js` | **网页端脚本**（Tampermonkey 用户脚本） | 浏览器安装 Tampermonkey 后，导入这个脚本文件 |
| `SHA256SUMS.txt` | 两个文件的校验值（可选） | 用于确认下载完整，普通用户不校验也能用 |

> 两个文件版本号必须一致；压缩包里的 `PS-to-Web` 文件夹必须保留，不要只把 `manifest.json` 拖进 `Plug-ins`。
> 更新时请同时替换 PS 插件文件夹和油猴脚本。

### 三步快速安装

1. **装 PS 端**：完全退出 Photoshop。把 `PS-to-Web-Transporter-v1.15.78-plugin.zip` 解压到 Photoshop 的 `Plug-ins` 目录，最终应存在：
   `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins\PS-to-Web\manifest.json`
   （您的 Photoshop 版本或安装盘不同时，用对应目录替换前面部分。）然后重启 Photoshop。
2. **装浏览器端**：在 Chrome / Edge 等 Chromium 浏览器（也包括 Ego Lite 等同类浏览器）中安装 **Tampermonkey（篡改猴）** 扩展；然后把 `PS-to-Web-Transporter-v1.15.78.user.js` 导入 Tampermonkey。部分新版浏览器还需要在扩展详情里打开 **「允许运行用户脚本 / Allow User Scripts」**。
3. **配对使用**：Photoshop 顶部菜单「增效工具 / Plugins」→「PS-to-Web」打开面板，点面板里的 **「启动服务」**；首次启动本地桥接时留意弹窗并点「允许 / 运行」。服务启动成功后，阅读并同意使用声明，再进入完整面板。随后浏览器打开任意普通网页，右侧应出现 **Web Transporter** 网页面板并显示已连接。

不会操作、需要看截图一步步做：请看 **[图文使用说明](docs/使用说明-图片版.md)**（推荐新手）。
更简洁的文字清单、Ego Lite 特殊开关、更新与卸载见：[安装与升级指南（文字版）](docs/INSTALL.md)。

### 🤖 让 Agent 帮你安装或排查

如果您想把安装、升级或查 Bug 交给 AI Agent，请先让它阅读仓库根目录的 **[AGENTS.md](AGENTS.md)**：

```text
请先阅读本仓库根目录的 AGENTS.md，再按其中的流程帮我安装 / 升级 / 排查 PS to Web Transporter。
如果遇到需要我本人确认的浏览器扩展步骤，请明确告诉我该怎么做。
```

> 浏览器扩展（Tampermonkey）的安装通常需要桌面操作能力；纯命令行/聊天 Agent 可能无法代装。`AGENTS.md` 已写明能力边界和人工接力方式。

---

## 功能一览

| 模块 | 说明 |
|---|---|
| 本地桥接 Bridge | 本机 HTTP 服务，默认监听 `127.0.0.1:19001`；由 PS 面板启动，负责 PS 与网页端之间传图 |
| PS → 网页 | 在 Photoshop 框选区域（或不选区导出整幅文档），导出为 PNG 到网页面板的「从 PS 接收」预备区，可注入剪贴板后 `Ctrl+V` |
| 网页 → PS | 网页下载/右键图片、拖入网页面板、或复制图片后在网页面板点「粘贴发送」，结果为**智能对象**置入当前文档 |
| 手动置入 | 直接把本地图片拖进 PS 面板「手动置入」区排队，点一次按序置入；也可从剪贴板置入 |
| 自动适配 | 有选区：等比缩放并居中到选区范围内，置入后恢复选区；无选区：等比适配整幅画布（小图会放大铺满一边）并居中 |
| 接收历史 | PS 面板保留最近 20 条接收记录，可回看和重发/置入 |
| 三类缓存 | PS 发出 / 网页传来 / 外部图片分别留档于插件数据目录的 `wt-cache`，可在面板清理 |
| 截图发送 | 网页面板可截取屏幕区域并发送到 PS（需要浏览器分享屏幕授权） |
| 置入前检查 | 网页结果先在面板内解码、校验、转码，再由宿主检查并置入；拦截损坏、非图片、超大内容 |
| 使用声明 | 首次使用时在 PS 面板阅读并同意；同意状态保存在本机 |

> 界面里沿用内部名称「Web Transporter」；对外公开项目名称是 **PS to Web Transporter**。

---

## 环境要求

| 项 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 |
| Photoshop | 24.2 及以上，Windows 版（UXP 插件） |
| 浏览器 | 安装 Tampermonkey（或兼容用户脚本管理器）的 Chromium 系浏览器 |
| Node.js | 桥接需要 `node.exe`；优先使用 Adobe Creative Cloud 自带的 Node，其次使用系统安装的 Node.js（建议 LTS） |
| 端口 | 本机 `19001` 未被其他程序占用 |
| 源码构建 | Node.js + npm（只有开发者需要） |

---

## 日常使用（简版）

1. **PS → 网页**：PS 里框选区域 → PS 面板导出并发送 → 网页面板「从 PS 接收」出现图片 → 在网页面板把它注入剪贴板，到目标网站输入框 `Ctrl+V`。
2. **网页 → PS**：在网页面板点「粘贴发送」；或把图片拖进网页面板；或开启下载拦截/右键拦截后抓取网页图片（仅支持顶层与同源 iframe 内的图片）。
3. **不经过网页**：把本地图片拖进 PS 面板的「手动置入」区 → 点「置入文档」；或复制图片后点「从剪贴板置入」。
4. 置入规则：有选区时匹配选区；无选区时适配画布。全选整幅画布这类虚选区按无选区处理。

更完整的按钮说明与常见问题见 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) 和各面板内提示。

---

## 已知限制

- **仅 Windows**；依赖 Photoshop UXP 与 Windows 的启动器。
- **跨站 iframe 内的图片抓不到**：浏览器的下载拦截、右键拦截只对顶层页面和可访问的同源 iframe 生效。典型例子是 Google Colab 的输出在 `*.googleusercontent.com` 的跨站 iframe 中，自动下载/右键拦截不可用；请改用目标网站自己的复制按钮，再到网页面板「粘贴发送」，或先把图保存到本地再拖进 PS 面板手动置入。
- **画布类网站（如 ComfyUI、RunningHub 等）**可能拦截页面自动化：网页面板的快速粘贴或拖拽注入可能不生效；请改用「注入剪贴板」按钮后按 `Ctrl+V`，或使用网站自带上传按钮并配合「粘贴发送」。
- **拖拽到网页输入区只支持部分网站**；不可用时请走剪贴板。
- **Colab 等跨站页面不能直接从网页面板拖入生成区**：这是 Chromium 的跨站 iframe 安全限制，不是权限问题；请使用目标页面的复制按钮 → 网页面板「粘贴发送」。
- **积压结果会被丢弃**：如果 PS 面板长时间不可见、Photoshop 被最小化/系统卡顿，网页端已发出的结果可能滞留在桥接队列；取回时若已超过 120 秒，面板会按安全策略拒绝自动置入（日志提示“收到阻断期间返回的图像，已阻止置入”）。遇到时请回到 Photoshop、确认面板在线后，从网页面板重新发送。
- 手动置入支持 png / jpg / webp / bmp / gif；**不支持 PSD**。
- 在 Ego Lite 等 Chromium 浏览器中，仅安装 Tampermonkey 不够，还必须打开该扩展的「允许运行用户脚本」；其他浏览器或扩展版本可能也有类似开关。

---

## 安全说明

- Bridge 默认只监听本机 `127.0.0.1:19001`，设计为同一台电脑上的个人使用；**不要把端口暴露到公网或不可信网络**。
- 本工具不隶属于 Adobe、Photoshop、Tampermonkey、Google 或任何目标网站，也未获得其背书。
- 请只从官方扩展商店安装 Tampermonkey，并只安装本仓库 Releases 中的用户脚本；不要运行来源不明的 CRX/EXE。
- 重要工程请先保存并备份；本软件按现状提供，不附带任何担保。

---

## 项目结构（源码）

```text
.
├── src/                         # Photoshop 插件宿主（UXP）
│   ├── main.vue                 # 宿主壳
│   ├── webview-setup-host.ts    # WebView 初始化与消息分发
│   └── api/host-bridge.ts       # 桥接管理、选区导出、智能对象置入、缓存
├── webview-ui/                  # PS 面板界面（Vue 3 + Vite）
├── automation/tampermonkey/     # 网页端用户脚本（单文件源码）
├── bridge-server/               # 本地 HTTP 桥接（Node.js）与启动器
├── bridge-launcher/             # BridgeLauncher.exe 的 C# 源码
├── public/icons/                # 插件图标
├── docs/                        # 公开文档（安装、排查、架构、开发）
├── AGENTS.md                    # 给 AI Agent 的安装/排查指南
├── CHANGELOG.md                 # 公开版本记录
└── LICENSE                      # 免费使用许可（禁止转售）
```

开发与构建说明见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)；架构与排障入口见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 许可证与维护说明

- 本项目的源码公开，但**不是 OSI 认证的开源许可证项目**；采用自定义的 **《PS to Web Transporter 免费使用许可 v1.0》**，全文见 [LICENSE](LICENSE)。请同时阅读 [使用声明](docs/USAGE_STATEMENT.md)。
- 允许：免费使用（含商业创作）、复制、修改、分发；但**不得将本软件或其修改版拿去卖钱**，包括仅改名称、图标、界面风格、重写文档、少量代码或重新打包后的版本；也不得基于本软件做付费托管、订阅或付费插件包装。
- 这是一个个人阶段性公开的项目，**不承诺持续维护、及时回复 Issue/PR 或提供技术支持**；有能力的用户和 Agent 可依据本仓库文档自行排查、修改与构建。
