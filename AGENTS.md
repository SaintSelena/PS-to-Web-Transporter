# AGENTS.md — 给 AI Agent 的安装与排查指南

本文件写给接手本仓库的 AI Agent。人类用户先看 [README](README.md) 和带大图的 [图文使用说明](docs/使用说明-图片版.md)；同内容的纯文字清单在 [docs/INSTALL.md](docs/INSTALL.md)，方便 Agent 逐项执行。
目标：让 Agent 知道**先读什么、能做什么、什么时候必须请用户接手、如何证明真的成功**。

> 本项目是个人阶段性公开的项目，不承诺维护响应。你的任务是帮助当前用户在自己的电脑上安装、升级或定位问题，而不是等待维护者回复。

## 1. 项目一句话

**PS to Web Transporter** 是一个 Windows 上的**半自动图像互传工具**：Photoshop UXP 插件（含 PS 面板和本地桥接）+ 浏览器油猴脚本（网页右侧面板）。它把 Photoshop 的选区发到网页 AI / 在线工具，再把处理结果回传并贴回 PS 原位置；传图、回传和选区对齐由工具衔接，提示词与创作决定仍由用户掌控。默认本机运行，不向云端上传数据。

## 2. 先读什么（按任务）

| 用户的任务 | 必读文件（按顺序） |
|---|---|
| 安装 / 升级 / 卸载 | `README.md` → `docs/使用说明-图片版.md`（带截图，适合转述给普通用户）→ `docs/INSTALL.md`（文字版清单，按里面的步骤执行或转告用户） |
| 面板不显示、连不上、发图失败、图片没回到 PS | `README.md` 的「已知限制」→ `AGENTS.md`（本文件）→ `docs/TROUBLESHOOTING.md` |
| 要读懂代码 / 修改代码 / 修 Bug | 以上全部 → `docs/ARCHITECTURE.md` → `docs/DEVELOPMENT.md` |
| 许可证 / 能否二次分发 | `LICENSE` → `docs/USAGE_STATEMENT.md` |

文字版步骤清单维护在 `docs/INSTALL.md`；带 44 张实拍大图的逐步说明在 `docs/使用说明-图片版.md`。给普通用户讲解优先用图文版；修改安装步骤时两处一起更新，不要引入互相矛盾的描述。

## 3. 先判断自己的能力边界（重要）

| 你的能力 | 你能做什么 | 必须请用户接手的情况 |
|---|---|---|
| 能操作桌面 GUI（鼠标键盘、打开 Photoshop 和浏览器） | 可按 `docs/使用说明-图片版.md` / `docs/INSTALL.md` 引导或代操作安装；可查看面板界面 | 浏览器要求登录商店账号、出现扩展安装/权限确认、「允许运行用户脚本」这类安全开关时：先向用户说明它是什么、为什么要开，让用户确认/亲自点 |
| 只能读写文件、执行命令行，不能控制浏览器/Photoshop 界面 | 可以下载 Release 文件到本机、解压 ZIP 到 `Plug-ins`（若权限允许）、检查文件与日志、运行健康检查命令 | **不能代装 Tampermonkey、不能点浏览器扩展安装页、不能在 Photoshop 里打开面板确认**：给出下面的「人工接力清单」，等用户完成后继续做可自动化的验证 |

不要假设自己能操作浏览器就一定能安装扩展，也不要为了绕过限制去修改浏览器配置、关闭安全策略或使用来源不明的 CRX。

### 人工接力清单（浏览器部分，原样发给用户即可）

1. 在浏览器官方扩展商店安装并启用 **Tampermonkey（篡改猴）**。
2. 在扩展详情里打开 **「允许运行用户脚本 / Allow User Scripts」**（Ego Lite：`chrome://extensions` → 篡改猴 → 详情 → 允许运行用户脚本；Chrome/Edge 新版如存在该开关也需打开）。
3. 安装下载的 `PS-to-Web-Transporter-v1.15.88.user.js`（打开文件按 Tampermonkey 提示安装，或 Tampermonkey 管理面板 → 实用工具 → 导入文件）。
4. 打开任意普通 `https://` 网页，确认右侧出现「Web Transporter」面板并显示已连接；完成后告诉我。

## 4. 安装 / 升级时的硬规则

1. **给普通用户的文件只能来自 GitHub Releases**（`PS-to-Web-Transporter-v1.15.88-plugin.zip` 和 `PS-to-Web-Transporter-v1.15.88.user.js`），不要让用户自己编译；源码压缩包不是安装包。
2. ZIP 必须解压成 `<Photoshop安装目录>\Plug-ins\PS-to-Web\manifest.json`；保留 `PS-to-Web` 这一层。安装前请用户保存工作并**完全退出 Photoshop**；未经同意不要强杀 Photoshop 或丢弃未保存文档。
3. 写入 `C:\Program Files\Adobe\...` 需要管理员权限；权限不足时让用户以管理员解压或选择有写权限的安装位置，不要擅自改系统权限。
4. 只从官方扩展商店安装 Tampermonkey；只安装本仓库 Release 的用户脚本；不下载第三方“破解/增强”包。
5. 开启「允许运行用户脚本」属于安全敏感权限：解释它让浏览器可以运行未经扩展商店审核的脚本，仅在用户同意时操作。
6. 升级必须 PS 插件和油猴脚本使用**同一个版本**：先退出 PS、替换整个 `PS-to-Web` 文件夹、重启 PS，再在 Tampermonkey 中更新脚本并刷新网页。
7. 不要删除或重置用户的 Photoshop 文件、浏览器资料、缓存目录；需要清理时先说明范围并征得同意。
8. 本软件只做图像互传辅助：不要添加或鼓励自动填写/提交提示词、后台批量调度、账号或额度共享、采集/转售输出，或绕过验证码、频率/付费/风控等网站限制的能力；也不要把修改版包装成“AI 反代 / 官方 API”。详见使用声明第 4 节。

## 5. 怎么证明安装成功（分层验收，不靠猜）

| 层 | 检查方法 | 通过标准 |
|---|---|---|
| 文件落位 | 检查 `Plug-ins\PS-to-Web\manifest.json`、`index.html`、`bridge-server\server.mjs`、`bridge-server\BridgeLauncher.exe` 是否存在 | 文件齐全且只有一层 `PS-to-Web` |
| PS 插件与面板 | 请用户在 Photoshop 顶部「增效工具 / Plugins」打开 `PS-to-Web`，点「启动服务」；启动后应显示使用声明，同意后显示版本（如 `v1.15.88`） | 用户确认完整面板可见；首次已同意使用声明；如首启弹权限框，用户已点允许 |
| 桥接身份 | PowerShell：`Invoke-RestMethod http://127.0.0.1:19001/api/health \| ConvertTo-Json -Depth 3` | 返回 `ok: true`、`app: "web-transporter"`、`version` 与安装版本一致、`port: 19001` |
| 网页端 | 请用户在普通网页查看右侧面板 | 出现 `Web Transporter`、版本与 PS 端一致、显示已连接；无面板时先查「允许运行用户脚本」 |
| 端到端 | 请用户执行一次：PS 面板导出并发送 → 网页端能看到图；网页面板复制/粘贴发送一张图 → PS 面板日志出现「收到并校验网页图片」和「图片已置入文档」 | 两条方向都有**PS 面板日志或用户目视结果**；只有网页端“已发送”不算成功 |

> 如果用户无法确认 GUI 结果，要如实说「哪一步未验证」，不要写“安装成功”。

## 6. 排查 Bug：先取证，再判断

1. **先读** `README.md` 的已知限制和 `docs/TROUBLESHOOTING.md`；不要先把正常限制当故障修。
2. **收集三样东西**：两边的面板日志（PS 面板 + 网页面板）、桥接日志、版本信息（PS 面板版本、脚本 `@version`、浏览器名称/版本、Photoshop 版本）。
   - 启动器日志：`<插件目录>\bridge-server\BridgeLauncher.log`，若插件目录不可写则在 `%LOCALAPPDATA%\PS-to-Web\BridgeLauncher.log`。
   - 桥接数据/日志：`<插件目录>\bridge-server\shared-data\bridge.log`（或 `%LOCALAPPDATA%\PS-to-Web\shared-data\bridge.log`）。
   - 提醒用户：公开贴日志前删除个人路径、令牌、私人图片内容。
3. **记住两条链不对称**：PS → 网页是 PS 发任务、网页来取；网页 → PS 是网页传结果、PS 面板定时轮询来取。网页日志“已发送到 PS”只代表桥接收到，最终要看 PS 面板是否「收到并校验」「已置入文档」。
4. **常见误判**：
   - 浏览器面板不显示：优先查 Tampermonkey 是否启用、脚本是否启用、**「允许运行用户脚本」是否打开**（Ego Lite 必查），并用普通 `https://` 页面测试。
   - `19001` 健康检查返回的不是 `app: "web-transporter"`：端口被别的程序占用。不要杀害不认识的进程；告知用户冲突程序，由用户决定关闭它。
   - PS 面板日志出现「收到阻断期间返回的图像，已阻止置入。（延迟 N 秒）」：结果在桥接队列里滞留超过 120 秒或早于本次重连，被安全规则丢弃。让用户回到 PS、确认面板在线后重新从网页端发送；不要承诺旧图会补置入。
   - 下载拦截/右键拦截在 Colab 等页面无效：输出在跨站 iframe，钩子只挂顶层与同源 iframe；改用目标网站复制按钮 + 网页面板「粘贴发送」，或本地保存后手动置入。
   - 拖拽不进网页面板或输入端：先换「注入剪贴板」+ `Ctrl+V`；不要把网站自身的拖拽限制当插件故障。
5. 若怀疑系统卡顿（高内存/磁盘占用软件同时运行）或旧桥接进程残留：记录当时现象、桥接启动时间/版本（见 `bridge.log`），不要直接下结论；可让用户暂停重负载软件或在 PS 面板手动停止再启动桥接后做对照。

## 7. 要修改代码时

- 先读 `docs/ARCHITECTURE.md` 和 `docs/DEVELOPMENT.md`。
- 最小改动，保留已验收行为（尤其是：置入前校验、端口占用身份检查、超过 120 秒积压结果不自动置入、首次使用声明同意状态落盘）。
- 改版本号时所有位置一起改：`uxp.config.ts`、`package.json`、`webview-ui/src/main-webview.vue` 的 `APP_VERSION`、`automation/tampermonkey/web-transporter.user.js` 的 `@version`/`SCRIPT_VERSION`、`bridge-server/server.mjs` 的 `BRIDGE_VERSION`。
- 修改后至少：`node --check automation/tampermonkey/web-transporter.user.js`；构建 `webview-ui` 与根项目；在真实 Photoshop/浏览器里完成两条方向的冒烟验证。仓库目前没有自动化测试套件，不要声称“测试全过”。
- 不要在代码、文档、提交信息里加入真实姓名、个人邮箱、本机路径、机器名、局域网 IP 或令牌；提交前做一次敏感信息检查。
- 许可证不是 GPL/MIT 等开源许可：修改或分发时必须保留 `LICENSE` 与版权声明，不得把软件（含小改后的版本）拿去收费售卖；详见 `LICENSE`。

## 8. 交付给用户时的格式

请简要列出：
1. 已经完成并验证的步骤（附证据或用户确认结果）；
2. 因缺少权限/桌面能力而**未完成**的步骤，以及用户需要手动做什么；
3. 尚未验证的风险或观察项。

不要只说“好了/修好了”。拿不到证据时明确说没验证。
