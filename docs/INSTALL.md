# 安装与升级指南

> 适用版本：v1.15.88（Windows）
> 不想看长文？先看带 44 张截图的 **[图文使用说明](使用说明-图片版.md)**，或 README 顶部有「四步快速安装」。本文件是文字版清单，用于照着做或交给 Agent 时逐项核对。

## 0. 安装前检查环境

- Windows 10 / 11（64 位）。
- Photoshop 24.2 或更高版本。
- Chrome 或其他 Chromium 系浏览器。
- Node.js：桥接运行时需要 `node.exe`，启动器会优先使用 Adobe Creative Cloud 自带的 Node；找不到时安装 Node.js LTS（系统 PATH 可用，或默认路径 `C:\Program Files\nodejs\node.exe`）。统一安装引导程序发布后会自动扫描并内置 Node。

## 1. 先下载两个正式文件

不要自己编译。打开 Releases 页面下载：

**https://github.com/SaintSelena/PS-to-Web-Transporter/releases/latest**

| 文件 | 说明 |
|---|---|
| `PS-to-Web-Transporter-v1.15.88-plugin.zip` | Photoshop 插件包，**已经包含** `bridge-server` 桥接与启动器；解压即用 |
| `PS-to-Web-Transporter-v1.15.88.user.js` | 网页端油猴脚本；在浏览器里安装 |
| `SHA256SUMS.txt` | 两个文件的 SHA256，可选校验 |

> 请从 Releases 下载，不要在 GitHub 的源码压缩包（Download ZIP / Code → Download ZIP）里找安装包：源码压缩包是给开发者的，不含已构建好的 PS 插件。

---

## 2. 安装 Photoshop 插件

1. **完全退出 Photoshop**。
2. 找到 Photoshop 的安装目录，例如：
   `C:\Program Files\Adobe\Adobe Photoshop 2026\`
   进入其中的 `Plug-ins` 文件夹；如果该目录不存在可自行创建（名称以实际安装为准，部分版本为 `Plug-ins`）。
3. 把下载的 `PS-to-Web-Transporter-v1.15.88-plugin.zip` **解压到 `Plug-ins` 目录**。解压后必须形成这样一层：
   ```text
   <Photoshop 安装目录>\Plug-ins\PS-to-Web\manifest.json
   <Photoshop 安装目录>\Plug-ins\PS-to-Web\index.html
   <Photoshop 安装目录>\Plug-ins\PS-to-Web\assets\...
   <Photoshop 安装目录>\Plug-ins\PS-to-Web\bridge-server\server.mjs
   <Photoshop 安装目录>\Plug-ins\PS-to-Web\bridge-server\BridgeLauncher.exe
   ```
   - ✅ 正确：`Plug-ins\PS-to-Web\manifest.json`
   - ❌ 错误：`Plug-ins\manifest.json`（丢失了 `PS-to-Web` 这一层），或 `Plug-ins\PS-to-Web\PS-to-Web\manifest.json`（多套了一层）。
   - 写入 `C:\Program Files\...` 通常需要管理员权限；也可以把插件装到有写权限的自定义位置，只要路径结构相同。
4. 重新启动 Photoshop。
5. 在顶部菜单 **增效工具 / Plugins → PS-to-Web** 打开面板（不是「窗口 → 扩展」，那是旧 CEP 插件）。
6. 首次打开在面板里点 **「启动服务」**，并在弹窗中点「允许 / 运行」；桥接服务启动成功后会显示使用声明，阅读后勾选同意并开始使用。已同意过则直接进入完整面板。

> 环境：Windows 10/11；Photoshop 24.2 及以上。桥接运行时需要 `node.exe`：启动器会优先使用 Adobe Creative Cloud 自带的 Node；如果找不到，请安装 Node.js LTS（系统 PATH 中可用，或默认安装位置 `C:\Program Files\nodejs\node.exe`）。

---

## 3. 安装浏览器端（Tampermonkey + 用户脚本）

### 3.1 安装 Tampermonkey（篡改猴）

- 在 Chrome、Edge 或其他 Chromium 系浏览器的**官方扩展商店**搜索并安装 **Tampermonkey**。
- 只从官方扩展商店安装；不要安装来源不明的 CRX 或第三方改包。
- 安装后确认扩展处于启用状态。

### 3.2 安装 `PS-to-Web-Transporter-v1.15.88.user.js`

任选一个成功的方法：

- **方法 A（推荐，通用）**：在浏览器已启用 Tampermonkey 的情况下，打开下载好的 `.user.js` 文件（或把文件拖进浏览器窗口），Tampermonkey 会弹出安装确认页 → 点「安装」。
- **方法 B（导入）**：点击浏览器工具栏的 Tampermonkey 图标 →「管理面板 / Dashboard」→ 切换到「实用工具 / Utilities」→ 在「从文件导入 / Import from file」选择该 `.user.js` → 确认安装。
- **方法 C（手动新建）**：Tampermonkey 管理面板 → 点「+」新建脚本 → 用该文件全部内容替换编辑器内容 → `Ctrl+S` 保存。

脚本名称应为 **Web Transporter**，版本号 **1.15.88**；在管理面板的「已安装脚本」里应能看到且为启用状态。

### 3.3 打开「允许运行用户脚本」开关（重要）

新版 Chromium 系浏览器为了安全，默认不允许扩展在网页中执行用户脚本。只安装 Tampermonkey 和脚本可能仍然看不到面板。

- **Ego Lite / 同类 Chromium 浏览器**：地址栏打开 `chrome://extensions` → 找到 **篡改猴 / Tampermonkey** → 点「详情」→ 找到 **「允许运行用户脚本 / Allow User Scripts」** 开关并打开（如页面提示需要开发者模式，请同时打开右上角「开发者模式」）。
- **Chrome / Edge**：如果脚本不运行，也请到扩展管理页检查 Tampermonkey 的详情页是否有「允许用户脚本 / Allow User Scripts」开关；不同版本名称或位置略有差异。扩展商店、`chrome://` 开头的内部页面和浏览器新标签页不会运行用户脚本，请到普通的 `https://` 网页测试。
- 该开关会让 Tampermonkey 能运行未经浏览器商店审核的脚本，请确认您信任所安装的脚本（本脚本只有本仓库 Releases 的版本）。

### 3.4 首次连接授权

- 第一次打开普通网页时，Tampermonkey 可能弹出「是否允许连接到 `127.0.0.1` / `localhost`」等跨域请求确认；请选择允许（或总是允许）。
- 面板应出现在网页右侧，标题 **Web Transporter**。

---

## 4. 检查安装是否成功

| 检查项 | 通过标准 |
|---|---|
| PS 插件已加载 | 顶部「增效工具 / Plugins」能看到 `PS-to-Web`，点开有面板 |
| PS 面板与桥接 | 面板状态显示已连接（本机 `127.0.0.1:19001`）；首次可能弹出权限框，已点允许 |
| 桥接身份正确 | 见下方健康检查，返回 JSON 中 `"app":"web-transporter"` |
| 网页脚本已运行 | 在普通网页右侧出现 `Web Transporter` 面板，版本 `1.15.88` |
| PS → 网页 | PS 面板导出并发送后，网页面板「从 PS 接收」出现同一张图 |
| 网页 → PS | 在网页面板点「粘贴发送」（或注入剪贴板后复制图片再发），PS 面板日志出现「收到并校验网页图片」并提示「图片已置入文档」 |

桥接健康检查（PowerShell，可选）：

```powershell
Invoke-RestMethod http://127.0.0.1:19001/api/health | ConvertTo-Json -Depth 3
```

预期至少包含：`ok: true`、`app: "web-transporter"`、`version: "1.15.88"`、`port: 19001`。如果返回的是其他程序或没有响应，见 `docs/TROUBLESHOOTING.md`。

---

## 5. 升级

1. 从 Releases 下载**同一版本**的新插件包和新用户脚本（不要混用不同版本的 PS 端与网页端）。
2. 完全退出 Photoshop。
3. 删除（或改名备份）原来的 `Plug-ins\PS-to-Web` 文件夹，把新压缩包解压到 `Plug-ins`，确认仍是 `Plug-ins\PS-to-Web\manifest.json`。不要只覆盖旧文件而留下过期文件。
4. 重新启动 Photoshop，打开面板。
5. 在 Tampermonkey 中更新/重新导入对应的新 `.user.js`，保存并刷新网页。
6. 如面板提示缓存或使用声明状态异常，重启一次 Photoshop 和浏览器。

---

## 6. 卸载

- PS 端：退出 Photoshop → 删除 `Plug-ins\PS-to-Web` 文件夹。
- 浏览器端：在 Tampermonkey 管理面板删除 `Web Transporter` 脚本；不再需要时可卸载 Tampermonkey。
- 可选清理运行期数据：
  - 插件数据目录（UXP 的 PluginData，含 `usage-accepted.json`、`wt-cache` 缓存）会保留在 `%APPDATA%\Adobe\UXP\PluginsStorage\PHSP\<版本号>\External\com.pstransporter.plugin\PluginData` 下；确认不再使用后可手动删除该插件目录。
  - 桥接日志与队列：`<插件目录>\bridge-server\shared-data` 或 `%LOCALAPPDATA%\PS-to-Web\shared-data`。
