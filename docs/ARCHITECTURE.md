# 架构与排障入口

> 适用于 v1.15.81 公开源码。这里只写稳定的结构和入口；安装步骤见 `INSTALL.md`，按现象排查见 `TROUBLESHOOTING.md`。

## 1. 三层组成

| 层 | 源码位置 | 运行位置 / 形态 | 职责 |
|---|---|---|---|
| Photoshop 宿主与 PS 面板 | `src/`、`webview-ui/` | 打包为 UXP 插件，位于 `<Photoshop>\Plug-ins\PS-to-Web\`；由内置 WebView2 显示 Vue 面板 | 启动/停止桥接；导出选区为 PNG；读取粘贴/拖入的本地图；校验网页返回结果并置入为智能对象；缓存；使用声明同意状态 |
| 本地桥接 Bridge | `bridge-server/server.mjs`、`bridge-launcher/BridgeLauncher.cs` | 独立后台 Node 进程，默认 `127.0.0.1:19001`，由 `BridgeLauncher.exe` 启动 | 在本机 HTTP 上暂存 PS 发出的任务和网页回传的结果，供双方轮询领取；健康检查返回身份 |
| 网页端脚本 | `automation/tampermonkey/web-transporter.user.js` | 浏览器 Tampermonkey 用户脚本，注入所有 http/https 顶层页面（`@noframes`） | 显示右侧浮动面板；接收/发送图片；下载拦截、右键拦截、页面下载钩子；粘贴、拖拽、截图发送；通过 `GM_xmlhttpRequest` 与本机桥接通信 |

## 2. 数据流

### PS → 网页
1. PS 面板请求宿主导出选区（无选区时导出整幅文档，可能有二次确认）；宿主生成 PNG 并交给网页面板等待/同步信息。
2. 用户在 PS 面板点导出并发送：PS 面板把任务上传到桥接（`latest-task.json` 语义，单条任务覆盖）。
3. 网页面板定时向桥接取任务；拿到后显示在「从 PS 接收」区，并将图片写入剪贴板或由用户拖拽使用。
4. 如果网页端当时未打开，任务可暂存在桥接；之后打开网页仍可能取到上次未取走的任务（所以要注意时间与版本）。

### 网页 → PS
1. 网页面板通过粘贴发送、拖拽返回、下载/右键钩子获得图片 Blob。
2. 脚本把图片转成 base64（必要时按设置压缩）并 `POST` 给桥接的结果接口；桥接把结果存入 `result-queue.json` 队列并分配 `createdAt`。
3. PS 面板在主页面里通过定时器轮询桥接结果（`peek → 校验 → claim`），不是桥接主动推送。
4. PS 面板先解码/校验/转 PNG，再交给宿主；宿主再次做魔数、大小和格式校验，然后在 `executeAsModal` 中创建临时文件并 `placeEvent` 为智能对象，按选区或画布适配后清理临时文件并恢复选区。
5. 若结果在队列中已超过 120 秒，或早于本次桥接重连前 5 秒，PS 面板会丢弃并写错误日志「收到阻断期间返回的图像，已阻止置入」——这是安全策略，不是崩溃。

> 排障要点：两边方向不对称。PS → 网页是“网页来取”，网页 → PS 是“PS 面板来取”。网页端日志“已发送到 PS”只证明桥接收到了结果，最终成功必须以 PS 面板日志和 Photoshop 实际置入为准。

## 3. 关键模块入口

| 文件 | 入口/关键词 | 说明 |
|---|---|---|
| `src/main.vue` | `onUxpCommand`、`uxphidepanel`/`uxpshowpanel`、`shutdownHostBridge` | 宿主壳；文档级 `uxpcommand` 转成面板可见性通知，卸载时请求停桥接 |
| `src/webview-setup-host.ts` | `webviewInitHost`、`postToWebview`、`notifyPanelVisibility` | 创建/销毁 WebView2，与前端 postMessage |
| `src/api/host-bridge.ts` | `startBridge`、`launchBridge`、`checkBridgeHealth`、`stopBridge`、`placeImageAsSmartObject`、`fitLayerInDoc`、`placeImageFromCache`、`readUsageAccepted`/`writeUsageAccepted`、`exportSelection` | 宿主全部能力：桥接目录优先取已安装插件内的 `bridge-server`；选区导出；智能对象置入与适配；缓存；同意状态落盘 |
| `webview-ui/src/main-webview.vue` | `pollLatestResult`、`STALE_RESULT_MS`、`bridgeConnectedAt`、`postPsPresence`、`handleHostMessage`、`wt-*` 消息 | PS 面板主组件；结果轮询、过期拦截、状态区、收发/手动置入/缓存 UI；`CONSUMER_KEY` 标识本次面板实例 |
| `automation/tampermonkey/web-transporter.user.js` | `@version`、`SCRIPT_VERSION`、`GM_xmlhttpRequest`、`installHooksInWindow`、`installContextMenuInWindow`、粘贴/拖拽/截图处理 | 单文件用户脚本；只挂顶层与同源 iframe；面板 DOM 与全部前端逻辑 |
| `bridge-server/server.mjs` | `BRIDGE_VERSION`、`PROTOCOL_VERSION`、`app: "web-transporter"`、`/api/health`、结果队列 | 本机 HTTP 服务；数据目录由 `BRIDGE_DATA_DIR` 指定；`bridge.log` 只记录启动/停止等生命周期，不是逐请求访问日志 |
| `bridge-launcher/BridgeLauncher.cs` | `ResolveNodePath`、`sharedDataDir` | 查找可用的 `node.exe`（优先 Adobe CC，其次系统），写入启动器日志，以隐藏进程启动 `server.mjs` 并设置 `BRIDGE_DATA_DIR` |
| `webview-ui/src/usage-statement.ts`、`docs/USAGE_STATEMENT.md` | 使用声明文本与首次同意 | 同意状态通过宿主保存到插件数据目录 `usage-accepted.json`，不再依赖易失的 localStorage |

## 4. 本机端口与身份校验

- 默认本机模式监听 `127.0.0.1:19001`。
- `GET /api/health` 返回 `ok`、`app: "web-transporter"`、`port`、`mode`、`protocol`、`version`、`tokenRequired`、`psOnline`、`hasTask`、`hasResult`、`queueDepth` 等字段。
- 客户端（PS 面板与油猴脚本）会校验响应里的 `app` 身份，确认对面是本软件而不是碰巧占用 19001 的其他程序；桥接端遇到端口占用会记录忙状态并退出，不会让两个程序都伪装成桥接。
- 网页端通过桥接的 `/api/presence` 为 PS 面板签到；health 中的 `psOnline` 供网页端判断 PS 面板是否在线。面板隐藏时只停止签到，不代表桥接停止。

## 5. 运行期数据（不在公开仓库内）

| 数据 | 位置 | 说明 |
|---|---|---|
| 三类图片缓存 | 插件 DataFolder：`%APPDATA%\Adobe\UXP\PluginsStorage\PHSP\<版本号>\External\com.pstransporter.plugin\PluginData\wt-cache\{ps-out,web-in,external}` | 每类上限约 30 张 / 7 天 / 500MB，超限删最旧；面板可清理 |
| 使用声明同意标记 | 同 PluginData：`usage-accepted.json` | 落盘，重启仍有效；UDT 开发态每次加载可能重新弹出，正式安装不受影响 |
| 桥接数据 / 队列 / 日志 | `<插件目录>\bridge-server\shared-data\`，不可写时 `%LOCALAPPDATA%\PS-to-Web\shared-data\` | `bridge.log`、`bridge-config.json`、`latest-task.json`、`result-queue.json`、`result-ids.json` 等 |
| 启动器日志 | `<插件目录>\bridge-server\BridgeLauncher.log`，回退 `%LOCALAPPDATA%\PS-to-Web\BridgeLauncher.log` | 定位“桥接为什么没启动/用的哪个 node/数据写哪了” |

> 公开源码中 `src/api/host-bridge.ts` 的 `devBridgeDir` 已留空，不能写死任何人的本机路径。安装版（manual ZIP）会从已安装插件目录里的 `bridge-server` 解析，不依赖这个开发回退值。

## 6. 已验收且不要破坏的安全/行为约束

- 网页结果进入 Photoshop 前有多层校验：桥接 body 上限、解码后单图上限（约 40MB）、栅格格式与魔数检查；拒绝 SVG、损坏或非图片内容。
- 结果积压保护：超过 120 秒或早于本次重连的结果不自动置入，避免恢复/重连后批量乱置入。
- 首次使用必须同意使用声明；同意状态落盘到插件数据目录。
- 端口占用必须先识别身份后连接，不向非本软件服务发送图片或令牌。
- 只有 Windows 是正式支持平台；仅做本机手动中转，不做提示词管理、自动提交或自动回填。
