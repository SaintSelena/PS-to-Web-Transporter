# 开发与构建指南

> 本文件面向想读源码、构建或修改本项目的开发者和 AI Agent。普通用户无需构建，直接到 GitHub Releases 下载安装包即可。

## 1. 环境

- Windows 10 / 11
- Node.js（建议 LTS）与 npm
- Photoshop 24.2 及以上（开发调试通常配合 **UXP Developer Tool**）
- 用于查看网页端的 Chromium 浏览器 + Tampermonkey

## 2. 目录

```text
src/                         PS 插件宿主（UXP，Vue 壳）
webview-ui/                  PS 面板界面（Vue 3 + Vite）
automation/tampermonkey/     网页端用户脚本源码（单文件）
bridge-server/               本地 HTTP 桥接（Node.js）
bridge-launcher/             BridgeLauncher.exe 的 C# 源码
public/icons/                插件图标
docs/                        公开文档
```

更详细的分层、数据流与排障入口见 `docs/ARCHITECTURE.md`。

## 3. 安装依赖并构建

```powershell
cd webview-ui
npm ci
npm run build

cd ..
npm ci
npm run build
```

- `webview-ui` 构建结果会被同步到根项目产物；根项目构建输出到 `dist/`（含 `manifest.json`、`index.html`、`assets/`、`webview-ui/main.html` 等）。
- 公开仓库的 `package.json` 只保留开发/构建脚本；维护者内部的版本发布脚本不随源码公开，正式安装包请看 Releases。

## 4. 开发态加载

1. 启动 **UXP Developer Tool（UDT）**，Add Plugin 选择根目录构建出的 `dist/manifest.json`，或加载 `dist/`。
2. UDT 调试时没有安装包自带的内置桥接目录。请打开 `src/api/host-bridge.ts`，把两处 `const devBridgeDir = "";` 改为你**本机克隆的** `bridge-server` 绝对路径（例如 `D:\\Projects\\PS-to-Web-Transporter\\bridge-server`，注意 TypeScript 字符串里反斜杠要双写或改用正斜杠），再重新 `npm run build`。**不要提交包含本机路径的修改**；发布用的安装版不需要这一步。
3. 在 Photoshop 中通过 UDT Load 调试；也可单独运行桥接做接口调试：
   ```powershell
   node bridge-server\server.mjs
   Invoke-RestMethod http://127.0.0.1:19001/api/health | ConvertTo-Json -Depth 3
   ```
4. 网页端直接调试 `automation/tampermonkey/web-transporter.user.js`：修改后先做 `node --check automation\tampermonkey\web-transporter.user.js`，再在 Tampermonkey 里更新脚本并刷新普通网页。
   - 注意 Ego Lite 等浏览器需开启扩展的「允许运行用户脚本」；Tampermonkey 未开启时脚本完全不执行，容易误判为代码问题。
   - 不要提交个人机器名、局域网 IP、真实邮箱、令牌或个人绝对路径。

## 5. 版本号同步

当前公开版本为 **1.15.80**。修改并准备重新发布时，请同步以下位置（保持 PS 端/网页端/桥接版本一致）：

| 位置 | 字段 |
|---|---|
| `uxp.config.ts` | `version` |
| `package.json` | `version` |
| `webview-ui/src/main-webview.vue` | `APP_VERSION` |
| `automation/tampermonkey/web-transporter.user.js` | 头部 `// @version` 与源码 `SCRIPT_VERSION` |
| `bridge-server/server.mjs` | `BRIDGE_VERSION` |

此外还要更新本仓库公开文档与 README 中写明的下载文件名、版本号。

## 6. 测试与验证

本仓库目前没有自动化测试套件。最低验证要求：

1. `node --check automation\tampermonkey\web-transporter.user.js` 通过。
2. `webview-ui` 与根项目 `npm run build` 通过。
3. 在真实 Windows + Photoshop + 浏览器里做冒烟验证：
   - 打开 PS 面板，桥接 `http://127.0.0.1:19001/api/health` 返回 `app:"web-transporter"` 且版本一致；
   - PS → 网页：导出一张图，网页面板能收到；
   - 网页 → PS：网页面板粘贴发送/拖入一张图，PS 面板日志出现「收到并校验网页图片」和「图片已置入文档」，且 Photoshop 中实际出现图层。
4. 改动涉及置入、桥接或校验时，额外检查失败路径不会误置入、不会批量补置入过期结果、不会向非本软件的端口占用方发送数据。

## 7. 打包成安装 ZIP（维护者说明）

对普通用户，安装包只通过 GitHub Releases 分发。维护者本地构建时，根项目 `dist/` 加上 `bridge-server/`（含 `BridgeLauncher.exe`、`server.mjs` 等）与根目录的安装说明会被打成 `PS-to-Web/` 单层目录的 ZIP；`BridgeLauncher.exe` 的源码在 `bridge-launcher/BridgeLauncher.cs`。网页端用户脚本等同于 `automation/tampermonkey/web-transporter.user.js`。

> 发布到公开渠道前必须从**已清理个人信息的源码**重新构建，并扫描产物确认不含机器名、个人路径、局域网 IP、个人邮箱或令牌。

## 8. 贡献与修改原则

- 先读 `AGENTS.md` 与 `docs/ARCHITECTURE.md`，保持最小改动和向后兼容。
- 保留已有安全与体验约束：置入前多层校验、端口占用身份校验、首次使用声明同意落盘、超过 120 秒的积压结果不自动置入。
- 许可证是自定义免费使用许可，不是 GPL/MIT；提交贡献即表示同意按仓库现有许可分发，详见 `LICENSE`。

## 9. 许可证提醒

本项目源码公开，但禁止将软件或其修改版（包括仅改名称、图标、界面、文档、少量代码或重新打包的版本）出租、出售或付费包装。详见 `LICENSE` 与 `docs/USAGE_STATEMENT.md`。
