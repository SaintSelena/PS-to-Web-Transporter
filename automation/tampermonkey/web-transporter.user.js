// ==UserScript==
// @name         Web Transporter
// @namespace    photoshop-to-web-transporter
// @version      1.15.88
// @description  纯手动搬运工具 - 网页侧面板。PS 选区导出 ↔ 网页下载拦截/右键发送。
// @author       PS to Web Transporter
// @match        *://*/*
// @noframes
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @connect      byteimg.com
// @connect      *
// @run-at       document-end
// ==/UserScript==

(function () {
  "use strict";

  if (window.__WEB_TRANSPORTER_RUNNING__) return;
  window.__WEB_TRANSPORTER_RUNNING__ = true;

  // ---- Constants ----
  const DEFAULT_BRIDGE_URL = "http://127.0.0.1:19001";
  const BRIDGE_PORT_CANDIDATES = [19001, 19002, 19003, 19004, 19005];
  const SCRIPT_VERSION = "1.15.88";
  const USAGE_NOTICE_KEY = "wt_usage_notice_v1";
  const USAGE_TEXT = [
    "Web Transporter 使用声明（摘要，完整条款见安装包 docs/USAGE_STATEMENT.md）",
    "",
    "1. 许可：免费使用（含商业创作），可修改与分发；不得转售本软件本身，不得以本软件为基础提供付费托管/订阅/增值服务。",
    "2. 独立开发：本项目代码由维护者编写；早期设计曾参考社区同类工具的公开思路。与 Adobe、Photoshop、Tampermonkey 及各目标网站无隶属或背书关系。",
    "3. 合法使用：遵守所在地区法律与目标网站服务条款；不得侵权、批量抓取、绕过付费或技术保护措施。所处理内容的合法性由使用者负责。",
    "4. 风险：本软件按现状提供，不附带担保；由 AI 辅助开发，可能存在未知缺陷，可能导致 Photoshop 崩溃或数据丢失。请随时保存并备份重要素材。",
    "5. 责任：在适用法律允许的最大范围内，开发者不承担间接或后果性损失；全部责任不超过你为使用本软件支付的费用（免费则为 0）。",
    "6. 数据：以本地处理为主；会写入本地缓存与日志（可能含路径、网页地址），不主动上传你的创作内容。",
    "7. 支持：个人项目，不承诺技术支持、更新或维护。",
    "8. 法律：适用中华人民共和国法律；争议由境内有管辖权的人民法院处理；境外用户应自行遵守当地法律。",
  ].join("\n");
  const COLLAPSED_KEY = "wt_panel_collapsed";
  const POSITION_KEY = "wt_panel_position";
  const PANEL_WIDTH_KEY = "wt_panel_width";
  const SHORTCUT_PASTE_KEY = "wt_shortcut_paste_enabled"; // 保持 key 不变以兼容旧存储
  const DOWNLOAD_INTERCEPT_KEY = "wt_download_intercept_enabled";
  const CONTEXT_MENU_INTERCEPT_KEY = "wt_context_menu_intercept_enabled";
  const MANUAL_SEND_KEY = "wt_manual_send_enabled";
  const PASTE_SEND_KEY = "wt_paste_send_enabled";
  const SCREENSHOT_SEND_KEY = "wt_screenshot_send_enabled";
  const LAN_ENABLED_KEY = "wt_lan_enabled";
  const LOG_ENABLED_KEY = "wt_log_enabled";
  const BRIDGE_URL_KEY = "wt_bridge_url";
  const BRIDGE_TOKEN_KEY = "wt_bridge_token";
  const HISTORY_LIMIT = 50;
  const LOG_LIMIT = 50;
  const SEND_HISTORY_LIMIT = 20;
  const SEND_HISTORY_BYTES = 64 * 1024 * 1024;
  let sendHistoryIndex = 0;
  let historyResendBusy = false;

  // ---- State ----
  const state = {
    bridgeConnected: false,
    authFailed: false, // 401/403 后停止轮询，等用户重新保存连接
    psOnline: false, // PS 面板是否在桥接签到（桥接在 /api/health 里回报）
    psLastSeenMs: null,
    portConflict: "", // 端口被其他程序占用时的提示（对面不是本软件）
    bridgeUrl: DEFAULT_BRIDGE_URL,
    bridgeToken: "",
    quickPasteEnabled: true,
    hasReceivedTask: false, // 区分"未传来内容"和"传来空内容"
    downloadInterceptEnabled: true,
    contextMenuInterceptEnabled: true, // 右键图片拦截，默认开启（可独立关闭）
    manualSendEnabled: false,
    pasteSendEnabled: false,
    screenshotSendEnabled: false,
    lanEnabled: false,
    logEnabled: false,
    imageInfo: null, // { name, size, width, height, blobUrl, blob }
    lastTransmission: null, // { time, size }
    historyEntries: [],
    logs: [],
    _logIdCounter: 0,
    panelCollapsed: false,
    panelPosition: null, // { left, top }
    panelBodyHeight: 260,
    panelHeightManual: false,
    panelWidth: 300,
  };

  // ---- Bridge polling ----
  const CONSUMER_KEY = "web-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  let healthPollTimer = null;
  let taskPollTimer = null;
  let presencePollTimer = null;
  let probePollTimer = null;
  let uiTickTimer = null;
  const HEALTH_POLL_MS = 5000;
  const TASK_POLL_MS = 2000;
  const PRESENCE_POLL_MS = 5000;
  const PROBE_POLL_MS = 2000;

  // ---- Persistence helpers ----
  const parseStoredPosition = (raw) => {
    if (!raw || typeof raw !== "object") return null;
    const left = Number(raw.left);
    const top = Number(raw.top);
    if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
    return { left, top };
  };

  const parseStoredHeight = (raw) => {
    const h = Number(raw);
    return Number.isFinite(h) ? Math.round(h) : null;
  };

  const isLocalBridgeUrl = (raw) => {
    try {
      const u = new URL(raw);
      return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname);
    } catch {
      return true;
    }
  };

  const normalizeBridgeConfig = (rawUrl, rawToken) => {
    let url = String(rawUrl || "").trim();
    let token = String(rawToken || "").trim();
    let corrected = false;

    const looksLikeConnectionString = (value) =>
      /^https?:\/\//i.test(value) ||
      (value.includes("#") && /^https?:\/\//i.test(value.split("#")[0]));

    const splitConnectionString = (value) => {
      const hashIndex = value.indexOf("#");
      if (hashIndex >= 0) {
        return { url: value.slice(0, hashIndex).trim(), token: value.slice(hashIndex + 1).trim() };
      }
      return { url: value.trim(), token: "" };
    };

    // 兼容：整串连接串被粘进「令牌」框
    if (looksLikeConnectionString(token)) {
      const parsed = splitConnectionString(token);
      url = parsed.url;
      token = parsed.token;
      corrected = true;
    }

    // 地址框里带 #token
    if (url.includes("#")) {
      const parsed = splitConnectionString(url);
      url = parsed.url;
      if (!token) token = parsed.token;
    }

    if (!url) url = DEFAULT_BRIDGE_URL;
    if (!/^https?:\/\//i.test(url)) url = "http://" + url;
    url = url.replace(/\/+$/, "");
    return { url, token, corrected };
  };

  state.panelCollapsed = GM_getValue(COLLAPSED_KEY, false) === true;
  state.panelPosition = parseStoredPosition(GM_getValue(POSITION_KEY, null));
  state.quickPasteEnabled = GM_getValue(SHORTCUT_PASTE_KEY, true) !== false;
  state.downloadInterceptEnabled = GM_getValue(DOWNLOAD_INTERCEPT_KEY, true) !== false;
  state.contextMenuInterceptEnabled = GM_getValue(CONTEXT_MENU_INTERCEPT_KEY, true) !== false;
  state.manualSendEnabled = GM_getValue(MANUAL_SEND_KEY, false) === true;
  state.pasteSendEnabled = GM_getValue(PASTE_SEND_KEY, false) === true;
  state.screenshotSendEnabled = GM_getValue(SCREENSHOT_SEND_KEY, false) === true;
  state.logEnabled = GM_getValue(LOG_ENABLED_KEY, false) === true;

  {
    const stored = normalizeBridgeConfig(
      GM_getValue(BRIDGE_URL_KEY, DEFAULT_BRIDGE_URL),
      GM_getValue(BRIDGE_TOKEN_KEY, ""),
    );
    state.bridgeUrl = stored.url;
    state.bridgeToken = stored.token;
    state.lanEnabled = GM_getValue(LAN_ENABLED_KEY, false) === true;
    if (!state.lanEnabled) {
      state.bridgeUrl = DEFAULT_BRIDGE_URL;
      state.bridgeToken = "";
    }
  }

  // ---- Helpers ----
  const pad = (n) => String(n).padStart(2, "0");
  const formatTime = (ms) => {
    const d = new Date(ms || Date.now());
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };

  const clamp = (v, min, max) => Math.min(Math.max(min, v), max);

  // Trusted Types 兼容：Gemini 等 Google 页面不允许直接 innerHTML 赋值
  // 此函数自动检测并在需要时使用 Trusted Types 策略
  let _trustedPolicy = null;
  try {
    if (typeof trustedTypes !== "undefined" && trustedTypes.createPolicy) {
      _trustedPolicy = trustedTypes.createPolicy("web-transporter-panel", {
        createHTML: function (input) { return input; },
      });
    }
  } catch (_e) { /* Trusted Types 不可用，使用原始 innerHTML */ }
  const setSafeHTML = function (el, html) {
    if (_trustedPolicy) {
      el.innerHTML = _trustedPolicy.createHTML(html);
    } else {
      el.innerHTML = html;
    }
  };

  const clampPosition = (left, top, width, height) => {
    const maxLeft = Math.max(0, window.innerWidth - width);
    const maxTop = Math.max(0, window.innerHeight - height);
    return {
      left: clamp(left, 0, maxLeft),
      top: clamp(top, 0, maxTop),
    };
  };

  // 自动适配时高度由内容决定；这个上限同时是手动拖动高度时的上限。
  const clampBodyHeight = (h) => clamp(Math.round(h), 160, Math.max(160, window.innerHeight - 70));
  const clampPanelWidth = (w) =>
    clamp(Math.round(w), 260, Math.max(260, Math.min(720, window.innerWidth - 16)));

  const persistPosition = (left, top) => {
    state.panelPosition = { left, top };
    GM_setValue(POSITION_KEY, state.panelPosition);
  };

  const persistPanelWidth = (w) => {
    state.panelWidth = clampPanelWidth(w);
    GM_setValue(PANEL_WIDTH_KEY, state.panelWidth);
  };

  state.panelWidth = clampPanelWidth(parseStoredHeight(GM_getValue(PANEL_WIDTH_KEY, 300)) || 300);

  const persistCollapsed = (v) => {
    state.panelCollapsed = v;
    GM_setValue(COLLAPSED_KEY, v);
  };

  const persistQuickPaste = (v) => {
    state.quickPasteEnabled = v;
    GM_setValue(SHORTCUT_PASTE_KEY, v);
  };

  const persistDownloadIntercept = (v) => {
    state.downloadInterceptEnabled = v;
    GM_setValue(DOWNLOAD_INTERCEPT_KEY, v);
  };

  const persistContextMenuIntercept = (v) => {
    state.contextMenuInterceptEnabled = v;
    GM_setValue(CONTEXT_MENU_INTERCEPT_KEY, v);
  };

  const persistManualSend = (v) => {
    state.manualSendEnabled = v;
    GM_setValue(MANUAL_SEND_KEY, v);
  };

  const persistPasteSend = (v) => {
    state.pasteSendEnabled = v;
    GM_setValue(PASTE_SEND_KEY, v);
  };

  const persistScreenshotSend = (v) => {
    state.screenshotSendEnabled = v;
    GM_setValue(SCREENSHOT_SEND_KEY, v);
  };

  const persistLanEnabled = (v) => {
    state.lanEnabled = v;
    GM_setValue(LAN_ENABLED_KEY, v);
  };

  const persistLogEnabled = (v) => {
    state.logEnabled = v;
    GM_setValue(LOG_ENABLED_KEY, v);
  };

  const addLog = (level, message) => {
    state._logIdCounter++;
    state.logs.push({
      id: state._logIdCounter,
      time: formatTime(),
      level,
      message,
    });
    if (state.logs.length > LOG_LIMIT) {
      state.logs = state.logs.slice(-LOG_LIMIT);
    }
    if (logContainerEl) refreshLogContainer();
  };

  const addHistory = (title, detail, blob = null, failed = false, reason = "") => {
    if (!blob) return;
    const entry = {
      id: "h-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
      time: formatTime(),
      title,
      detail: String(detail || ""),
      size: Number(blob.size) || 0,
      blob,
      blobUrl: URL.createObjectURL(blob),
      failed: Boolean(failed),
      reason: String(reason || ""),
    };
    state.historyEntries.unshift(entry);
    sendHistoryIndex = 0;
    while (state.historyEntries.length > SEND_HISTORY_LIMIT ||
      state.historyEntries.reduce((sum, item) => sum + (item.size || 0), 0) > SEND_HISTORY_BYTES) {
      const removed = state.historyEntries.pop();
      if (!removed) break;
      try { URL.revokeObjectURL(removed.blobUrl); } catch {}
    }
  };

  // ---- DOM refs ----
  let panelRoot = null;
  let headerEl = null;
  let bodyEl = null;
  let resizeHandleEl = null;
  let widthResizeHandleEl = null;
  let leftResizeHandleEl = null;
  let topResizeHandleEl = null;
  let toggleBtnEl = null;
  let logContainerEl = null;

  // ---- Build Panel ----
  const buildPanel = () => {
    // Container
    panelRoot = document.createElement("div");
    panelRoot.id = "wt-panel-root";
    panelRoot.style.width = state.panelWidth + "px";

    // Header (draggable)
    headerEl = document.createElement("div");
    headerEl.id = "wt-panel-header";
    setSafeHTML(headerEl, `
      <span id="wt-panel-title">Web Transporter</span>
      <span id="wt-panel-connection">
        <span id="wt-panel-dot" style="background:#808080"></span>
        <span id="wt-panel-conn-label">未连接</span>
      </span>
      <button id="wt-panel-toggle" title="折叠/展开">${state.panelCollapsed ? "▶ 展开" : "▼ 折叠"}</button>
    `);

    // Body
    bodyEl = document.createElement("div");
    bodyEl.id = "wt-panel-body";
    setSafeHTML(bodyEl, buildBodyHTML());
    bodyEl.style.height = "auto";

    // Resize handle
    resizeHandleEl = document.createElement("div");
    resizeHandleEl.id = "wt-panel-resize";
    resizeHandleEl.title = "上下拖动调整高度";

    widthResizeHandleEl = document.createElement("div");
    widthResizeHandleEl.id = "wt-panel-resize-x";
    widthResizeHandleEl.title = "左右拖动调整宽度";

    leftResizeHandleEl = document.createElement("div");
    leftResizeHandleEl.id = "wt-panel-resize-left";
    leftResizeHandleEl.title = "左右拖动调整宽度（右边不动）";

    topResizeHandleEl = document.createElement("div");
    topResizeHandleEl.id = "wt-panel-resize-top";
    topResizeHandleEl.title = "上下拖动调整高度（底边不动）";

    panelRoot.appendChild(headerEl);
    panelRoot.appendChild(bodyEl);
    panelRoot.appendChild(resizeHandleEl);
    panelRoot.appendChild(widthResizeHandleEl);
    panelRoot.appendChild(leftResizeHandleEl);
    panelRoot.appendChild(topResizeHandleEl);
    document.body.appendChild(panelRoot);

    // Cache refs
    toggleBtnEl = headerEl.querySelector("#wt-panel-toggle");
    logContainerEl = bodyEl.querySelector("#wt-log-container");

    // Apply position
    applyPosition();

    // Apply collapsed state
    applyCollapsed();

    // Bind events
    bindEvents();

    // 每块面板加折叠三角
    installSectionCollapse();

    // Auto-scroll log to bottom
    if (logContainerEl) {
      logContainerEl.scrollTop = logContainerEl.scrollHeight;
    }
  };

  const buildBodyHTML = () => {
    return `
      <!-- Section 1: Status -->
      <div id="wt-status-section" class="wt-section wt-section-status">
        <div class="wt-section-header">
          <span class="wt-section-title-text">状态</span>
          <span id="wt-status-summary" class="wt-section-summary"></span>
        </div>
        <div class="wt-section-body">
          <div class="wt-version">v${SCRIPT_VERSION}</div>
          <div id="wt-status-conclusion" class="wt-conclusion wt-tone-err">未连接</div>
          <div class="wt-fact"><span class="wt-fact-key">桥接服务</span><span id="wt-fact-bridge" class="wt-fact-value">○ 不可达</span></div>
          <div class="wt-fact"><span class="wt-fact-key">PS 面板</span><span id="wt-fact-ps" class="wt-fact-value">— 未知</span></div>
          <div class="wt-fact wt-fact-link">
            <span class="wt-fact-key">链路</span>
            <div class="wt-link-switch" role="group" aria-label="链路选择">
              <button id="wt-link-local" type="button" class="wt-link-btn">本机</button>
              <button id="wt-link-lan" type="button" class="wt-link-btn">局域网</button>
            </div>
          </div>
          <div id="wt-status-lan-block" class="wt-status-lan-block" style="display:none">
            <div id="wt-lan-settings" class="wt-lan-settings">
              <div class="wt-conn-heading">
                <span>主机连接（地址 / 令牌）</span>
              </div>
              <div class="wt-hint-text">从主机面板复制地址和令牌，或把完整连接串粘贴到下面任一框。</div>
              <div class="wt-button-row wt-row-right">
                <button id="wt-conn-paste-all" class="wt-btn">一键粘贴连接串</button>
              </div>
              <div id="wt-conn-details" class="wt-conn-body">
                <div class="wt-field-row">
                  <span class="wt-field-label">地址</span>
                  <input id="wt-bridge-url" class="wt-input" type="text" placeholder="http://192.168.1.100:19001" />
                </div>
                <div class="wt-field-row">
                  <span class="wt-field-label">令牌</span>
                  <div class="wt-token-wrap">
                    <input id="wt-bridge-token" class="wt-input" type="password" placeholder="主机面板的令牌" />
                    <button id="wt-conn-eye" class="wt-eye" type="button" data-visible="false" title="显示令牌">
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
                        <circle cx="12" cy="12" r="3" />
                        <line class="wt-eye-slash" x1="3" y1="3" x2="21" y2="21" />
                      </svg>
                    </button>
                  </div>
                </div>
                <div class="wt-button-row">
                  <button id="wt-bridge-save" class="wt-btn">保存并重连</button>
                  <button id="wt-bridge-test" class="wt-btn">测试连接</button>
                  <span id="wt-bridge-mode" class="wt-hint-text"></span>
                </div>
                <div id="wt-conn-error" class="wt-conn-error" style="display:none"></div>
              </div>
            </div>
          </div>
          <div class="wt-fact"><span class="wt-fact-key">上次发送</span><span id="wt-status-last" class="wt-fact-value wt-dim">-</span></div>

          <div id="wt-port-conflict" class="wt-port-conflict" style="display:none"></div>
          <div id="wt-status-hint" class="wt-status-hint" style="display:none">
            <span id="wt-status-hint-text"></span>
            <button id="wt-status-jump" class="wt-btn-sm">去设置</button>
          </div>
        </div>
      </div>

      <!-- Section 2: Receive from PS -->
      <div id="wt-receive-section" class="wt-section">
        <div class="wt-section-header">从 PS 接收</div>
        <div class="wt-section-body">
          <div class="wt-field-row">
            <span class="wt-field-label">图片：</span>
            <span id="wt-prep-image" class="wt-field-value wt-dim">（无图片）</span>
          </div>
          <div id="wt-prep-preview" class="wt-image-preview-area" style="display:none">
            <img id="wt-prep-img" class="wt-image-preview" draggable="true" />
            <div class="wt-image-hint">可拖拽到网页图片输入区，或注入剪贴板后 Ctrl+V</div>
          </div>
          <div id="wt-prep-warning" class="wt-prep-warning" style="display:none"></div>
          <div class="wt-button-row">
            <button id="wt-prep-inject" class="wt-btn wt-btn-primary">注入剪贴板</button>
          </div>
          <div id="wt-clipboard-status" class="wt-clipboard-status" style="display:none"></div>
        </div>
      </div>

      <!-- Section 3: Send to PS -->
      <div id="wt-send-section" class="wt-section">
        <div class="wt-section-header">发送到 PS</div>
        <div class="wt-section-body">
          <div class="wt-subsection-title">发送历史</div>
          <div id="wt-send-history" class="wt-send-history">
            <div id="wt-send-history-empty" class="wt-send-history-empty">暂无发送记录</div>
            <div id="wt-send-history-preview" class="wt-send-history-preview" style="display:none">
              <img id="wt-send-history-img" class="wt-send-history-img" />
            </div>
          </div>
        </div>
      </div>

      <!-- Section 4: Manual Send (optional) -->
      <div id="wt-drag-section" class="wt-section">
        <div class="wt-section-header">拖拽发送</div>
        <div class="wt-section-body">
          <div id="wt-drop-zone" class="wt-drop-zone wt-drop-zone-off">
            <div id="wt-drop-zone-text" class="wt-drop-zone-text">拖拽图片到此处发送到 PS</div>
          </div>
          <div class="wt-hint-text">从网页图片或电脑文件拖进来即可发送</div>
        </div>
      </div>

      <div id="wt-paste-section" class="wt-section">
        <div class="wt-section-header">粘贴发送</div>
        <div class="wt-section-body">
          <div class="wt-button-row">
            <button id="wt-paste-and-send" class="wt-btn wt-btn-primary">粘贴图片并发送</button>
          </div>
          <div id="wt-overlap-warning" class="wt-overlap-warning" style="display:none">
            粘贴发送与右键拦截可能发生操作重叠，非特殊情况不要同时开启，否则可能影响使用体验。
          </div>
        </div>
      </div>

      <div id="wt-screenshot-section" class="wt-section">
        <div class="wt-section-header">截屏发送</div>
        <div class="wt-section-body">
          <div class="wt-button-row">
            <button id="wt-screenshot-start" class="wt-btn wt-btn-primary">截屏</button>
          </div>
          <div class="wt-hint-text">点「截屏」后选择共享画面，拖选范围再发送到 PS</div>
          <div class="wt-hint-text wt-shot-esc">按 ESC、双击左键或单击右键退出截屏状态</div>
          <div id="wt-shot-status" class="wt-hint-text wt-shot-status" style="display:none"></div>
        </div>
      </div>

      <!-- Section 5: Settings -->
      <div id="wt-settings-section" class="wt-section">
        <div class="wt-section-header">设置</div>
        <div class="wt-section-body">
          <div class="wt-settings-group">
            <div class="wt-default-layout-row">
              <div class="wt-settings-label">默认布局</div>
              <button id="wt-restore-defaults" class="wt-btn-sm">恢复</button>
            </div>
            <div class="wt-hint-text">只展开从 PS 接收和发送到 PS；下载/右键拦截开，拖拽/粘贴关</div>
          </div>

          <div class="wt-settings-group">
            <div class="wt-settings-label">图片填入方式</div>
            <div class="wt-toggle-row">
              <span class="wt-toggle-label">快速粘贴</span>
              <label id="wt-toggle-quick-paste-setting" class="wt-toggle">
                <input type="checkbox" ${state.quickPasteEnabled ? "checked" : ""}>
                <span class="wt-toggle-slider"></span>
              </label>
              <span class="wt-hint-text">按下鼠标时自动注入剪贴板，随时 Ctrl+V 粘贴</span>
            </div>
          </div>

          <div class="wt-settings-group">
            <div class="wt-settings-label">图片拦截方式</div>
            <div class="wt-toggle-row">
              <span class="wt-toggle-label">下载拦截</span>
              <label id="wt-toggle-intercept" class="wt-toggle">
                <input type="checkbox" ${state.downloadInterceptEnabled ? "checked" : ""}>
                <span class="wt-toggle-slider"></span>
              </label>
              <span id="wt-intercept-status" class="wt-intercept-status wt-intercept-off">未激活</span>
              <span class="wt-hint-text">自动发送浏览器下载的图片到 PS</span>
            </div>
            <div class="wt-toggle-row">
              <span class="wt-toggle-label">右键拦截</span>
              <label id="wt-toggle-context-menu" class="wt-toggle">
                <input type="checkbox" ${state.contextMenuInterceptEnabled ? "checked" : ""}>
                <span class="wt-toggle-slider"></span>
              </label>
              <span id="wt-context-menu-status" class="wt-intercept-status wt-intercept-no-bridge">待连接</span>
              <span class="wt-hint-text">右键图片自动发送到 PS（可关闭）</span>
            </div>
          </div>

          <div class="wt-settings-group">
            <div class="wt-settings-label">手动发送</div>
            <div class="wt-toggle-row">
              <span class="wt-toggle-label">拖拽发送</span>
              <label id="wt-toggle-manual-send" class="wt-toggle">
                <input type="checkbox" ${state.manualSendEnabled ? "checked" : ""}>
                <span class="wt-toggle-slider"></span>
              </label>
              <span class="wt-hint-text">显示「拖拽发送」面板</span>
            </div>
            <div class="wt-toggle-row">
              <span class="wt-toggle-label">粘贴发送</span>
              <label id="wt-toggle-paste-send" class="wt-toggle">
                <input type="checkbox" ${state.pasteSendEnabled ? "checked" : ""}>
                <span class="wt-toggle-slider"></span>
              </label>
              <span class="wt-hint-text">显示「粘贴发送」面板</span>
            </div>
            <div class="wt-toggle-row">
              <span class="wt-toggle-label">截屏发送</span>
              <label id="wt-toggle-screenshot-send" class="wt-toggle">
                <input type="checkbox" ${state.screenshotSendEnabled ? "checked" : ""}>
                <span class="wt-toggle-slider"></span>
              </label>
              <span class="wt-hint-text">显示「截屏发送」面板</span>
            </div>
          </div>

          <div class="wt-settings-group">
            <div class="wt-subsection-title">缓存管理</div>
            <div id="wt-cache-path" class="wt-hint-text">正在读取缓存目录...</div>
            <div class="wt-button-row">
              <button id="wt-cache-open" class="wt-btn">复制缓存地址</button>
              <button id="wt-cache-clear" class="wt-btn">清除缓存</button>
            </div>
            <div id="wt-cache-status" class="wt-hint-text"></div>
          </div>

          <div class="wt-settings-group">
            <div class="wt-inline-row">
              <span class="wt-settings-label">使用声明</span>
              <button id="wt-usage-open" class="wt-btn">查看全文</button>
            </div>
          </div>

          <div class="wt-settings-group">
            <div class="wt-toggle-row">
              <span class="wt-toggle-label">显示日志</span>
              <label id="wt-toggle-log" class="wt-toggle">
                <input type="checkbox" ${state.logEnabled ? "checked" : ""}>
                <span class="wt-toggle-slider"></span>
              </label>
              <span class="wt-hint-text">关闭后只隐藏日志，不停止记录</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Section 6: Log (optional) -->
      <div id="wt-log-section" class="wt-section wt-section-log">
        <div class="wt-section-header wt-log-header">
          <span>日志</span>
          <div class="wt-log-actions">
            <button id="wt-log-copy" class="wt-btn-sm">复制</button>
            <button id="wt-log-clear" class="wt-btn-sm">清空</button>
          </div>
        </div>
        <div id="wt-log-container" class="wt-log-container"></div>
      </div>

      <!-- 使用声明全文 -->
      <div id="wt-usage-modal" class="wt-modal" style="display:none">
        <div class="wt-modal-card">
          <div class="wt-modal-title">Web Transporter 使用声明</div>
          <div id="wt-usage-text" class="wt-modal-body"></div>
          <label class="wt-consent-line is-locked">
            <input type="checkbox" checked disabled>
            <span>已阅读并同意在遵守法律法规和相关条款的条件下使用本插件</span>
          </label>
          <div class="wt-button-row">
            <button id="wt-usage-close" class="wt-btn wt-btn-primary">同意并继续使用</button>
          </div>
        </div>
      </div>
    `;
  };


  // ---- 每个区块的折叠三角（状态持久化，仿 PS 侧面板）----
  const SECTION_COLLAPSE_KEY = "wt_section_collapsed_v2";
  const DEFAULT_COLLAPSED_SECTIONS = {
    "wt-status-section": true,
    "wt-receive-section": false,
    "wt-send-section": false,
    "wt-drag-section": true,
    "wt-paste-section": true,
    "wt-screenshot-section": true,
    "wt-settings-section": true,
    "wt-log-section": true,
  };
  let collapsedSections = {};
  try {
    const saved = GM_getValue(SECTION_COLLAPSE_KEY, null);
    collapsedSections = saved && typeof saved === "object"
      ? { ...DEFAULT_COLLAPSED_SECTIONS, ...saved }
      : { ...DEFAULT_COLLAPSED_SECTIONS };
  } catch {
    collapsedSections = { ...DEFAULT_COLLAPSED_SECTIONS };
  }

  const applySectionCollapse = () => {
    document.querySelectorAll("#wt-panel-root .wt-section").forEach((sec) => {
      const id = sec.id || "";
      if (!id) return;
      const collapsed = collapsedSections[id] === true;
      sec.classList.toggle("wt-collapsed", collapsed);
      const btn = sec.querySelector(".wt-section-chevron");
      if (btn) btn.textContent = collapsed ? "▶" : "▼";
    });
  };

  const toggleSectionCollapse = (id) => {
    if (!id) return;
    collapsedSections[id] = !collapsedSections[id];
    try { GM_setValue(SECTION_COLLAPSE_KEY, collapsedSections); } catch {}
    applySectionCollapse();
    setPanelHeightAuto();
  };

  const installSectionCollapse = () => {
    document.querySelectorAll("#wt-panel-root .wt-section").forEach((sec) => {
      const header = sec.querySelector(".wt-section-header");
      if (!header || header.querySelector(".wt-section-chevron")) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "wt-section-chevron";
      btn.title = "折叠/展开";
      btn.textContent = "▼";
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleSectionCollapse(sec.id);
      });
      header.insertBefore(btn, header.firstChild);
      // 连续快速点击时，浏览器会把 click.detail 累加到 3、4，并不再派发第二个 dblclick。
      // 用偶数次点击判定双击，这样“折叠后立即再次双击展开”不会被吞掉。
      header.addEventListener("click", (e) => {
        if (e.detail < 2 || e.detail % 2 !== 0) return;
        const target = e.target && e.target.closest ? e.target.closest("button") : null;
        // 日志的「复制 / 清空」等按钮有自己的双击行为；折叠箭头允许双击（箭头自身两次 click + 偶数次判定净切换一次）。
        if (target && !target.classList.contains("wt-section-chevron")) return;
        e.preventDefault();
        try { window.getSelection()?.removeAllRanges(); } catch {}
        toggleSectionCollapse(sec.id);
      }, true);
    });
    applySectionCollapse();
  };

  // ---- Apply position / collapsed ----
  const applyPosition = () => {
    if (!panelRoot) return;
    const width = panelRoot.offsetWidth || 280;
    const height = panelRoot.offsetHeight || 60;
    const pos = state.panelPosition || { left: window.innerWidth - width - 16, top: 80 };
    const clamped = clampPosition(pos.left, pos.top, width, height);
    panelRoot.style.left = clamped.left + "px";
    panelRoot.style.top = clamped.top + "px";
    panelRoot.style.right = "auto";
    panelRoot.style.bottom = "auto";
    persistPosition(clamped.left, clamped.top);
  };

  const applyCollapsed = () => {
    if (!panelRoot) return;
    if (state.panelCollapsed) {
      panelRoot.classList.add("wt-collapsed");
      if (toggleBtnEl) toggleBtnEl.textContent = "▶ 展开";
    } else {
      panelRoot.classList.remove("wt-collapsed");
      if (toggleBtnEl) toggleBtnEl.textContent = "▼ 折叠";
    }
  };

  const setPanelHeightAuto = () => {
    state.panelHeightManual = false;
    if (bodyEl) bodyEl.style.height = "auto";
    if (panelRoot) applyPosition();
  };

  const setPanelHeightFromDrag = (height) => {
    state.panelHeightManual = true;
    const next = clampBodyHeight(height);
    state.panelBodyHeight = next;
    if (bodyEl) bodyEl.style.height = next + "px";
    return next;
  };

  // ---- UI update helpers ----
  const refreshPrepArea = () => {
    const imageEl = document.getElementById("wt-prep-image");
    const previewEl = document.getElementById("wt-prep-preview");
    const imgEl = document.getElementById("wt-prep-img");

    if (imageEl && previewEl && imgEl) {
      if (state.imageInfo) {
        imageEl.textContent = `${state.imageInfo.name || "图片"} / ${formatSize(state.imageInfo.size || 0)}`;
        imageEl.classList.remove("wt-dim");
        previewEl.style.display = "block";
      } else {
        imageEl.textContent = "（无图片）";
        imageEl.classList.add("wt-dim");
        previewEl.style.display = "none";
      }
    }

    // 简化后的两态提示：未收到 / 收到但无图
    const warnEl = document.getElementById("wt-prep-warning");
    if (warnEl) {
      const hasImage = !!(state.imageInfo && state.imageInfo.blobUrl);
      if (!state.hasReceivedTask) {
        warnEl.textContent = "⚠ 未收到内容，等待 PS 传输...";
        warnEl.style.display = "block";
      } else if (!hasImage) {
        warnEl.textContent = "⚠ 收到的是空内容，PS 未发送图片";
        warnEl.style.display = "block";
      } else {
        warnEl.style.display = "none";
      }
    }
    syncImageLightbox();
  };

  const setConnectionError = (message) => {
    const el = document.getElementById("wt-conn-error");
    if (!el) return;
    el.textContent = message || "";
    el.style.display = message ? "block" : "none";
  };

  const fillConnectionInputs = () => {
    const urlEl = document.getElementById("wt-bridge-url");
    const tokenEl = document.getElementById("wt-bridge-token");
    if (urlEl) urlEl.value = state.bridgeUrl;
    if (tokenEl) tokenEl.value = state.bridgeToken;
  };

  const refreshConnectionMode = () => {
    const modeEl = document.getElementById("wt-bridge-mode");
    const detailsEl = document.getElementById("wt-conn-details");
    if (state.authFailed && detailsEl) detailsEl.open = true;
    if (state.bridgeConnected) setConnectionError("");
    if (state.authFailed) setConnectionError("配对失败：请检查令牌与地址，然后重新保存");
    if (!modeEl) return;
    if (state.authFailed) {
      modeEl.textContent = "配对失败，请重新保存";
    } else if (state.bridgeConnected) {
      modeEl.textContent = "已连接主机";
    } else {
      modeEl.textContent = "未连接主机";
    }
  };

  const refreshConnectionSettings = () => {
    // 只更新状态文案，不覆盖用户正在编辑的输入框
    refreshConnectionMode();
  };

  const jumpToSettings = () => {
    const sec = document.getElementById("wt-settings-section");
    if (!sec) return;
    sec.scrollIntoView({ behavior: "smooth", block: "start" });
    addLog("info", "已定位到「设置」");
  };

  const refreshSendToPSArea = () => {
    const lastEl = document.getElementById("wt-status-last");
    const conflictEl = document.getElementById("wt-port-conflict");
    if (conflictEl) {
      conflictEl.textContent = state.portConflict || "";
      conflictEl.style.display = state.portConflict ? "block" : "none";
    }
    const lanWaiting = isLanMode() && !isLanConfigured();
    const connected = state.bridgeConnected && !lanWaiting;

    // ---- 一句结论 + 三行事实 ----
    const conclusionEl = document.getElementById("wt-status-conclusion");
    const bridgeEl = document.getElementById("wt-fact-bridge");
    const psEl = document.getElementById("wt-fact-ps");
    const hintEl = document.getElementById("wt-status-hint");
    const hintTextEl = document.getElementById("wt-status-hint-text");

    let tone = "err";
    let text = "桥接服务未启动";
    let hint = "到「设置」→「桥接服务」启动桥接。";
    let needJump = true;
    if (lanWaiting) {
      text = "局域网未填地址或密钥";
      hint = "";
      needJump = false;
    } else if (state.authFailed) {
      text = "密钥不对，请重新复制令牌";
      hint = "请在下方重新填写地址和令牌并保存。";
      needJump = false;
    } else if (connected) {
      if (state.psOnline) {
        tone = "ok";
        text = "已连上 PS 面板";
        hint = "";
      } else {
        tone = "wait";
        text = "已连上桥接，等待 PS 面板";
        hint = "打开「PS 面板」即可。";
        needJump = false; // PS 面板不在网页设置里，跳转没有意义
      }
    } else if (isLanMode()) {
      text = "连不上桥接服务";
      hint = "检查地址是否为 PS 所在机器的局域网地址，以及防火墙是否放行 19001。";
    }

    if (conclusionEl) {
      conclusionEl.className = "wt-conclusion wt-tone-" + tone;
      conclusionEl.textContent = text;
    }
    const summaryEl = document.getElementById("wt-status-summary");
    if (summaryEl) {
      summaryEl.className = "wt-section-summary wt-tone-" + tone;
      summaryEl.textContent = text;
    }
    if (bridgeEl) {
      if (connected) {
        bridgeEl.textContent = "● 可达 · " + shortenUrl(getBridgeUrl(), 42);
        bridgeEl.className = "wt-fact-value wt-tone-ok";
      } else if (state.authFailed) {
        bridgeEl.textContent = "○ 拒绝访问";
        bridgeEl.className = "wt-fact-value wt-tone-err";
      } else if (lanWaiting) {
        bridgeEl.textContent = "○ 未配置";
        bridgeEl.className = "wt-fact-value wt-tone-muted";
      } else {
        bridgeEl.textContent = "○ 不可达";
        bridgeEl.className = "wt-fact-value wt-tone-err";
      }
    }
    if (psEl) {
      if (!connected) {
        psEl.textContent = "— 未知";
        psEl.className = "wt-fact-value wt-tone-muted";
      } else if (state.psOnline) {
        const secs = Math.max(0, Math.round(Number(state.psLastSeenMs || 0) / 1000));
        psEl.textContent = "● 在线 · " + secs + " 秒前";
        psEl.className = "wt-fact-value wt-tone-ok";
      } else {
        psEl.textContent = "○ 暂无响应";
        psEl.className = "wt-fact-value wt-tone-muted";
      }
    }
    const linkLocal = document.getElementById("wt-link-local");
    const linkLan = document.getElementById("wt-link-lan");
    if (linkLocal) {
      const active = !isLanMode();
      linkLocal.classList.toggle("wt-link-active", active);
      linkLocal.setAttribute("aria-pressed", active ? "true" : "false");
    }
    if (linkLan) {
      const active = isLanMode();
      linkLan.classList.toggle("wt-link-active", active);
      linkLan.setAttribute("aria-pressed", active ? "true" : "false");
    }
    if (hintEl && hintTextEl) {
      hintEl.style.display = hint ? "" : "none";
      hintTextEl.textContent = hint;
      const jumpBtn = document.getElementById("wt-status-jump");
      if (jumpBtn) jumpBtn.style.display = needJump ? "" : "none";
    }

    if (lastEl) {
      if (state.lastTransmission) {
        lastEl.textContent = `${state.lastTransmission.time} / ${formatSize(state.lastTransmission.size)}`;
        lastEl.classList.remove("wt-dim");
      } else {
        lastEl.textContent = "-";
        lastEl.classList.add("wt-dim");
      }
    }
    // Connection dot
    const dot = document.getElementById("wt-panel-dot");
    const connLabel = document.getElementById("wt-panel-conn-label");
    if (dot) dot.style.background = connected ? "#40c040" : "#808080";
    if (connLabel) connLabel.textContent = connected ? "已连接" : "未连接";
    // Toggle sync
    const interceptCb = document.querySelector("#wt-toggle-intercept input");
    if (interceptCb) interceptCb.checked = state.downloadInterceptEnabled;
    // Intercept status indicator
    const interceptStatus = document.getElementById("wt-intercept-status");
    if (interceptStatus) {
      interceptStatus.classList.remove("wt-intercept-active", "wt-intercept-off", "wt-intercept-no-bridge");
      if (!state.downloadInterceptEnabled) {
        interceptStatus.textContent = "未激活";
        interceptStatus.classList.add("wt-intercept-off");
      } else if (!state.bridgeConnected) {
        interceptStatus.textContent = "待连接";
        interceptStatus.classList.add("wt-intercept-no-bridge");
      } else {
        interceptStatus.textContent = "拦截中";
        interceptStatus.classList.add("wt-intercept-active");
      }
    }
    // Context menu intercept toggle sync + status
    const contextMenuCb = document.querySelector("#wt-toggle-context-menu input");
    if (contextMenuCb) contextMenuCb.checked = state.contextMenuInterceptEnabled;
    const contextMenuStatus = document.getElementById("wt-context-menu-status");
    if (contextMenuStatus) {
      contextMenuStatus.classList.remove("wt-intercept-active", "wt-intercept-off", "wt-intercept-no-bridge");
      if (!state.contextMenuInterceptEnabled) {
        contextMenuStatus.textContent = "未激活";
        contextMenuStatus.classList.add("wt-intercept-off");
      } else if (!state.bridgeConnected) {
        contextMenuStatus.textContent = "待连接";
        contextMenuStatus.classList.add("wt-intercept-no-bridge");
      } else {
        contextMenuStatus.textContent = "拦截中";
        contextMenuStatus.classList.add("wt-intercept-active");
      }
    }
    // Drop zone availability（拖拽返回图片）：Bridge 未连接时变灰提示
    const dropZone = document.getElementById("wt-drop-zone");
    if (dropZone) {
      if (state.bridgeConnected) {
        dropZone.classList.remove("wt-drop-zone-off");
      } else {
        dropZone.classList.add("wt-drop-zone-off");
      }
    }
  };

  const refreshHistory = () => {
    const empty = document.getElementById("wt-send-history-empty");
    const preview = document.getElementById("wt-send-history-preview");
    const img = document.getElementById("wt-send-history-img");
    if (!empty || !preview || !img) return;

    const entries = state.historyEntries || [];
    if (entries.length === 0) {
      empty.style.display = "";
      preview.style.display = "none";
      img.removeAttribute("src");
      sendHistoryIndex = 0;
      syncImageLightbox();
      return;
    }

    if (sendHistoryIndex < 0) sendHistoryIndex = 0;
    if (sendHistoryIndex >= entries.length) sendHistoryIndex = entries.length - 1;
    const entry = entries[sendHistoryIndex];
    empty.style.display = "none";
    preview.style.display = entry.blobUrl ? "" : "none";
    if (entry.blobUrl) img.src = entry.blobUrl;
    else img.removeAttribute("src");
    syncImageLightbox();
  };

  const navigateSendHistory = (delta) => {
    if (!state.historyEntries.length) return;
    const nextIndex = clamp(sendHistoryIndex + delta, 0, state.historyEntries.length - 1);
    if (nextIndex === sendHistoryIndex) return;
    sendHistoryIndex = nextIndex;
    clearImageLightboxFeedback();
    refreshHistory();
  };

  const resendHistoryEntry = async () => {
    if (historyResendBusy) return;
    const entry = state.historyEntries[sendHistoryIndex];
    if (!entry || !entry.blob) return;
    historyResendBusy = true;
    const resendBtn = document.getElementById("wt-send-history-resend");
    if (resendBtn) resendBtn.disabled = true;
    clearImageLightboxFeedback();
    try {
      const base64 = await blobToBase64(entry.blob);
      const mimeType = entry.blob.type || "image/png";
      await postResult({
        taskId: "web-history-" + Date.now(),
        source: "web-history-resend",
        createdAt: Date.now(),
        imageBase64: base64,
        imageMimeType: mimeType,
        imageName: entry.title + "-" + entry.time + ".png",
        imageWidth: 0,
        imageHeight: 0,
      });
      addLog("success", "历史重发成功（原记录：" + entry.title + "）");
      addHistory("历史重发", entry.detail + "（原：" + entry.title + "）", entry.blob);
      refreshHistory();
      setImageLightboxFeedback("发送成功");
    } catch (err) {
      const reason = err.message || "未知错误";
      addLog("error", "历史重发失败: " + reason);
      addHistory("历史重发（失败）", entry.detail + "（原：" + entry.title + "）", entry.blob, true, reason);
      refreshHistory();
      setImageLightboxFeedback("发送失败", true);
    } finally {
      historyResendBusy = false;
      if (resendBtn) resendBtn.disabled = false;
    }
  };

  const blobToClipboardPng = async (blob) => {
    if (!blob) return null;
    if ((blob.type || "").toLowerCase() === "image/png") return blob;
    try {
      if (typeof createImageBitmap !== "function") return blob;
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      if (typeof bitmap.close === "function") bitmap.close();
      const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      return png || blob;
    } catch {
      return blob;
    }
  };

  const copyHistoryEntry = async () => {
    const entry = state.historyEntries[sendHistoryIndex];
    if (!entry || !entry.blob) return;
    clearImageLightboxFeedback();
    try {
      const clipBlob = await blobToClipboardPng(entry.blob);
      if (!clipBlob) throw new Error("图片 Blob 不可用");
      const clipType = clipBlob.type || "image/png";
      await navigator.clipboard.write([new ClipboardItem({ [clipType]: clipBlob })]);
      addLog("success", "发送历史图片已复制到剪贴板");
      setImageLightboxFeedback("已复制到剪贴板");
    } catch (err) {
      addLog("error", "复制发送历史图片失败: " + (err.message || "未知错误"));
      setImageLightboxFeedback("复制失败", true);
    }
  };

  const refreshLogContainer = () => {
    if (!logContainerEl) return;
    if (state.logs.length === 0) {
      setSafeHTML(logContainerEl, "");
      return;
    }
    setSafeHTML(logContainerEl, state.logs
      .map((e) => `<div class="wt-log-entry wt-log-${e.level}"><span class="wt-log-time">${e.time}</span><span class="wt-log-msg">${e.message}</span></div>`)
      .join(""));
    logContainerEl.scrollTop = logContainerEl.scrollHeight;
  };

  const applyPanelVisibility = () => {
    const drag = document.getElementById("wt-drag-section");
    const paste = document.getElementById("wt-paste-section");
    const shot = document.getElementById("wt-screenshot-section");
    const log = document.getElementById("wt-log-section");
    const lan = document.getElementById("wt-status-lan-block");
    const overlapWarning = document.getElementById("wt-overlap-warning");
    if (drag) drag.style.display = state.manualSendEnabled ? "" : "none";
    if (paste) paste.style.display = state.pasteSendEnabled ? "" : "none";
    if (shot) shot.style.display = state.screenshotSendEnabled ? "" : "none";
    if (log) log.style.display = state.logEnabled ? "" : "none";
    if (lan) lan.style.display = state.lanEnabled ? "" : "none";
    if (overlapWarning) {
      // 警告只跟"粘贴发送"有关：用户会先右键复制图片，右键拦截顺手把这次右键当下载发走
      overlapWarning.style.display =
        state.pasteSendEnabled && state.contextMenuInterceptEnabled ? "" : "none";
    }
  };

  const setManualSendEnabled = (enabled) => {
    persistManualSend(enabled);
    applyPanelVisibility();
    setPanelHeightAuto();
    refreshSendToPSArea();
  };

  const setPasteSendEnabled = (enabled) => {
    persistPasteSend(enabled);
    applyPanelVisibility();
    setPanelHeightAuto();
  };

  const setScreenshotSendEnabled = (enabled) => {
    persistScreenshotSend(enabled);
    applyPanelVisibility();
    setPanelHeightAuto();
  };

  // 一键回到默认：下载拦截开、右键拦截开、拖拽关、粘贴关、局域网关、日志关、快速粘贴开
  const restoreDefaultSettings = () => {
    setManualSendEnabled(false);
    setPasteSendEnabled(false);
    setScreenshotSendEnabled(false);
    setLanEnabled(false);
    setLogEnabled(false);
    updateQuickPasteState(true);
    updateContextMenuInterceptState(true);
    updateDownloadInterceptState(true);
    const sync = (sel, val) => {
      const el = document.querySelector(sel);
      if (el) el.checked = val;
    };
    sync("#wt-toggle-manual-send input", false);
    sync("#wt-toggle-paste-send input", false);
    sync("#wt-toggle-screenshot-send input", false);
    sync("#wt-toggle-log input", false);
    sync("#wt-toggle-quick-paste-setting input", true);
    sync("#wt-toggle-context-menu input", true);
    sync("#wt-toggle-intercept input", true);
    collapsedSections = { ...DEFAULT_COLLAPSED_SECTIONS };
    try { GM_setValue(SECTION_COLLAPSE_KEY, collapsedSections); } catch {}
    applySectionCollapse();
    setPanelHeightAuto();
    closeImageLightbox();
    addLog("info", "已恢复默认布局（只展开从 PS 接收和发送到 PS）");
    refreshAll();
  };

  const setLanEnabled = (enabled) => {    persistLanEnabled(enabled);
    if (enabled) {
      state.bridgeConnected = false;
    }
    if (!enabled) {
      state.bridgeUrl = DEFAULT_BRIDGE_URL;
      state.bridgeToken = "";
      state.authFailed = false;
      setConnectionError("");
      GM_setValue(BRIDGE_URL_KEY, state.bridgeUrl);
      GM_setValue(BRIDGE_TOKEN_KEY, "");
    }
    fillConnectionInputs();
    applyPanelVisibility();
    setPanelHeightAuto();
    refreshConnectionMode();
    refreshSendToPSArea();
    // 模式切换后缓存可用性变了，立刻刷新，避免黄字残留
    void refreshCacheInfo();
  };

  const setLogEnabled = (enabled) => {
    persistLogEnabled(enabled);
    applyPanelVisibility();
    setPanelHeightAuto();
    refreshLogContainer();
  };

  const refreshAll = () => {
    refreshPrepArea();
    refreshConnectionSettings();
    refreshSendToPSArea();
    refreshHistory();
    refreshLogContainer();
    applyPanelVisibility();
  };

  const formatSize = (bytes) => {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  };

  // 日志里打印地址时截断，避免一行刷屏；排查失败的请求时又要看得到关键部分。
  const shortenUrl = (url, max = 240) => {
    const s = String(url || "");
    return s.length > max ? s.slice(0, max) + "…" : s;
  };

  // 统一命名：用**当前网页域名**的前两级（去 www.）拼成头部，最多 16 个字符 + 时间戳 + 真实后缀
  const buildSendName = (url, mimeType) => {
    let brand = "image";
    try {
      const pageHost = String(location.hostname || "");
      const host = (pageHost || new URL(String(url || "")).hostname || "").replace(/^www\./i, "");
      const label = host
        .split(".")
        .filter(Boolean)
        .slice(0, 2)
        .join("_")
        .replace(/[^a-z0-9_]/gi, "")
        .toLowerCase()
        .slice(0, 16);
      if (label) brand = label;
    } catch {}
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, "0");
    const stamp =
      String(d.getFullYear()) + p2(d.getMonth() + 1) + p2(d.getDate()) +
      p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    const extMap = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp" };
    const ext = extMap[String(mimeType || "").toLowerCase()] || "png";
    return brand + "_" + stamp + "." + ext;
  };

  let healthFailCount = 0; // Consecutive health check failures — only disconnect after 2
  let _lastClipboardFingerprint = ""; // Avoid redundant clipboard writes on rapid mousedowns

  // ---- Bridge communication ----
  const getBridgeUrl = () => state.bridgeUrl || DEFAULT_BRIDGE_URL;
  const isLanMode = () => state.lanEnabled === true;
  const isLanConfigured = () =>
    state.lanEnabled && Boolean(state.bridgeToken) && !isLocalBridgeUrl(state.bridgeUrl);
  // 局域网 + 目标不是本机：这类情况下"只允许本机"的接口要绕开，不能当配对失败
  const isRemoteLanMode = () => isLanMode() && !isLocalBridgeUrl(getBridgeUrl());

  const handleAuthFailure = (status) => {
    state.authFailed = true;
    state.bridgeConnected = false;
    try { uninstallDownloadHooks(); } catch {}
    try { uninstallContextMenuHooks(); } catch {}
    try { stopBridgePolling(); } catch {}
    addLog("error", status === 401
      ? "配对失败：未提供令牌（401）。请在连接设置里粘贴主机的连接串"
      : "配对失败：令牌错误（403）。请重新粘贴连接串；若刚切换过局域网/重启过桥接，令牌会变，请先在「PS 面板」重新复制");
    setConnectionError(status === 401
      ? "配对失败：未提供令牌（401）"
      : "配对失败：令牌错误（403）");
    refreshConnectionMode();
    refreshSendToPSArea();
  };

  const bridgeFetch = async (apiPath, options = {}, maxRetries = 1) => {
    if (state.authFailed) {
      const e = new Error("AUTH_FAILED");
      e.status = 401;
      throw e;
    }
    if (state.lanEnabled && !isLanConfigured()) {
      const e = new Error("局域网模式尚未配置，请填写地址和密钥");
      e.status = 401;
      throw e;
    }
    const url = getBridgeUrl() + apiPath;
    const timeout = Number(options.timeout) || 8000;
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        // 用 GM_xmlhttpRequest 而非 fetch()：扩展上下文，跨机访问 LAN IP 不受页面 mixed-content / PNA 限制
        const res = await new Promise((resolve, reject) => {
          const headers = { "Content-Type": "application/json; charset=utf-8", ...(options.headers || {}) };
          if (state.bridgeToken) headers["X-Bridge-Token"] = state.bridgeToken;
          GM_xmlhttpRequest({
            method: options.method || "GET",
            url: url,
            headers: headers,
            data: options.body || undefined,
            timeout: timeout,
            onload: (r) => resolve(r),
            onerror: () => reject(new Error("桥接请求失败")),
            ontimeout: () => {
              const e = new Error("桥接请求超时");
              e.name = "TimeoutError";
              reject(e);
            },
          });
        });

        if (res.status === 401 || res.status === 403) {
          // 先解析服务端原因：loopback_only 只表示"这个功能仅本机可用"，
          // 不能当成配对失败（否则远程一连上读缓存就把整条连接判死）。
          let reason = "";
          let bodyError = "";
          try {
            const body = JSON.parse(res.responseText || "{}");
            reason = String(body?.reason || "");
            bodyError = String(body?.error || "");
          } catch {}
          const loopbackOnly = reason === "loopback_only" || bodyError === "loopback_only";
          // 本机模式下端口对面如果只是别的程序（401/403），不能当成 LAN 令牌错误
          // 并停掉健康轮询，否则后面的备用端口自动发现就永远不会再发生。
          if (!loopbackOnly && isRemoteLanMode()) handleAuthFailure(res.status);
          const label = loopbackOnly
            ? "该功能仅在本机可用 (403)"
            : (res.status === 401 ? "未提供令牌 (401)" : "令牌错误 (403)") +
              (reason ? "（" + reason + "）" : "");
          const e = new Error(label);
          e.status = res.status;
          e.reason = reason || bodyError;
          e.loopbackOnly = loopbackOnly;
          e.url = url;
          addLog(loopbackOnly ? "warn" : "error", "请求被拒：" + label + " · " + shortenUrl(url, 80));
          throw e;
        }
        if (res.status === 503) {
          const e = new Error("桥接队列已满 (503)");
          e.status = 503;
          throw e;
        }
        if (res.status < 200 || res.status >= 300) {
          const e = new Error(`HTTP ${res.status}`);
          e.status = res.status;
          throw e;
        }
        const text = res.responseText || "";
        return text ? JSON.parse(text) : {};
      } catch (err) {
        lastError = err;
        if (err.status === 401 || err.status === 403) throw err;
        if (attempt < maxRetries && err.status !== 503) {
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    }

    if (lastError && lastError.name === "TimeoutError") {
      throw new Error("桥接请求超时");
    }
    throw lastError;
  };

  let cacheInfoPath = "";
  const refreshCacheInfo = async () => {
    const pathEl = document.getElementById("wt-cache-path");
    const statusEl = document.getElementById("wt-cache-status");
    if (!pathEl) return;
    // 缓存接口只允许 PS 本机访问；跨机时直接说明，不再去撞 403
    if (isRemoteLanMode()) {
      cacheInfoPath = "";
      pathEl.textContent = "局域网模式下缓存管理不可用";
      pathEl.classList.add("wt-warn");
      if (statusEl) { statusEl.textContent = ""; statusEl.classList.remove("wt-warn"); }
      return;
    }
    pathEl.classList.remove("wt-warn");
    try {
      const data = await bridgeFetch("/api/cache-info", {}, 0);
      if (data && data.path) {
        cacheInfoPath = data.path;
        pathEl.textContent = "缓存目录：" + data.path;
        if (statusEl) statusEl.textContent = `${data.files || 0} 个文件 / ${formatSize(data.bytes || 0)}`;
      } else {
        cacheInfoPath = "";
        pathEl.textContent = "缓存目录：未找到（先运行一次 PS 插件）";
        if (statusEl) statusEl.textContent = "";
      }
    } catch {
      cacheInfoPath = "";
      pathEl.textContent = "缓存目录：读取失败（Bridge 未连接）";
      if (statusEl) statusEl.textContent = "";
    }
  };

  // 浏览器/脚本没有打开资源管理器文件夹的权限，改为复制路径，由用户自己粘贴打开。
  const copyPluginCachePath = async () => {
    const statusEl = document.getElementById("wt-cache-status");
    if (isRemoteLanMode()) {
      if (statusEl) {
        statusEl.textContent = "缓存地址仅 PS 本机可复制（局域网模式不可用）";
        statusEl.classList.add("wt-warn");
      }
      addLog("warn", "局域网模式下无法读取 PS 本机缓存路径");
      return;
    }
    if (!cacheInfoPath) {
      await refreshCacheInfo();
    }
    if (!cacheInfoPath) {
      if (statusEl) statusEl.textContent = "还没读到缓存目录，请确认桥接已连接后再试";
      addLog("warn", "复制缓存地址失败：尚未读取到缓存目录");
      return;
    }
    const ok = await copyToClipboard(cacheInfoPath);
    if (statusEl) {
      statusEl.textContent = ok
        ? "已复制缓存地址，粘贴到资源管理器地址栏即可打开"
        : "复制失败，请手动选中上面的路径";
    }
    addLog(ok ? "success" : "error", (ok ? "已复制缓存地址：" : "复制缓存地址失败：") + cacheInfoPath);
  };

  let cacheClearConfirm = false;
  let cacheClearTimer = null;
  const clearPluginCache = async () => {
    const btn = document.getElementById("wt-cache-clear");
    const statusEl = document.getElementById("wt-cache-status");
    if (isRemoteLanMode()) {
      if (statusEl) {
        statusEl.textContent = "清除缓存仅 PS 本机可用（局域网模式不可用）";
        statusEl.classList.add("wt-warn");
      }
      addLog("warn", "局域网模式下不能从网页端清除 PS 缓存");
      return;
    }
    if (!cacheClearConfirm) {
      cacheClearConfirm = true;
      if (btn) btn.textContent = "确认清除？";
      if (cacheClearTimer) clearTimeout(cacheClearTimer);
      cacheClearTimer = setTimeout(() => {
        cacheClearConfirm = false;
        cacheClearTimer = null;
        if (btn) btn.textContent = "清除缓存";
      }, 3000);
      return;
    }
    cacheClearConfirm = false;
    if (cacheClearTimer) { clearTimeout(cacheClearTimer); cacheClearTimer = null; }
    if (btn) btn.textContent = "清除缓存";
    try {
      const data = await bridgeFetch("/api/cache-clear", { method: "POST", body: "{}" }, 0);
      if (statusEl) statusEl.textContent = data && data.ok
        ? `已清除 ${data.deleted || 0} 项${data.failure ? "，失败 " + data.failure : ""}`
        : "清除失败：" + ((data && data.error) || "未知错误");
      refreshCacheInfo();
    } catch (err) {
      if (statusEl) statusEl.textContent = "清除失败：" + (err.message || "未知错误");
    }
  };


  // 结果上传：30s 超时、503/超时最多重试 3 次、resultId 幂等
  const postResult = async (payload) => {
    if (payload.imageBase64) {
      const approxBytes = Math.round(String(payload.imageBase64).length * 0.75);
      if (approxBytes > MAX_UPLOAD_BYTES) {
        const mb = (approxBytes / 1024 / 1024).toFixed(1);
        addLog("error", `图片约 ${mb} MB，超过 40MB 上限，已取消上传`);
        throw new Error(`图片约 ${mb} MB，超过 40MB 上限`);
      }
    }
    const body = {
      ...payload,
      resultId: payload.resultId || ("r-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8)),
    };
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await bridgeFetch("/api/result", {
          method: "POST",
          body: JSON.stringify(body),
          timeout: 30000,
        }, 0);
      } catch (err) {
        lastError = err;
        if (err.status === 503 || err.name === "TimeoutError") {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  };

  const probeBridgeConfig = (url, token) =>
    new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "GET",
        url: url + "/api/health",
        headers: token ? { "X-Bridge-Token": token } : {},
        timeout: 5000,
        onload: (res) => resolve({ status: res.status, text: res.responseText || "" }),
        onerror: () => resolve({ error: "无法连接（请检查地址/网络）" }),
        ontimeout: () => resolve({ error: "请求超时（5 秒）" }),
      });
    });

  let testingConnection = false;

  const testBridgeConfig = async () => {
    if (testingConnection) return;
    const urlEl = document.getElementById("wt-bridge-url");
    const tokenEl = document.getElementById("wt-bridge-token");
    const cfg = normalizeBridgeConfig(urlEl ? urlEl.value : "", tokenEl ? tokenEl.value : "");
    if (!/^https?:\/\//i.test(cfg.url)) {
      setConnectionError("地址格式无效");
      addLog("error", "测试失败：地址格式无效");
      return;
    }
    testingConnection = true;
    addLog("info", "测试连接: " + cfg.url + "（令牌长度 " + cfg.token.length + "）");
    try {
      const result = await probeBridgeConfig(cfg.url, cfg.token);
      if (result.error) {
        setConnectionError("测试失败：" + result.error);
        addLog("error", "测试失败：" + result.error);
        return;
      }
      if (result.status === 401) {
        setConnectionError("测试失败：未提供令牌（401）");
        addLog("error", "测试失败：未提供令牌（401）");
        return;
      }
      if (result.status === 403) {
        setConnectionError("测试失败：令牌错误（403）");
        addLog("error", "测试失败：令牌错误（403）");
        return;
      }
      if (result.status !== 200) {
        setConnectionError("测试失败：HTTP " + result.status);
        addLog("error", "测试失败：HTTP " + result.status);
        return;
      }
      let data = null;
      try { data = JSON.parse(result.text); } catch { /* handled below */ }
      if (!data) {
        setConnectionError("测试失败：返回不是 JSON（地址可能不是桥接）");
        addLog("error", "测试失败：返回不是 JSON（地址可能不是桥接）");
        return;
      }
      setConnectionError("");
      addLog("success", "测试成功：主机在线（模式 " + (data.mode === "lan" ? "局域网" : "本机") + "，版本 " + (data.version || "?") + "）");
    } finally {
      testingConnection = false;
    }
  };

  const pasteConnectionString = async () => {
    const urlEl = document.getElementById("wt-bridge-url");
    const tokenEl = document.getElementById("wt-bridge-token");
    if (!urlEl || !tokenEl) return;
    let text = "";
    try {
      text = String((await navigator.clipboard.readText()) || "").trim();
    } catch {
      addLog("warn", "读取剪贴板失败，请手动粘贴到「地址」或「令牌」框");
      return;
    }
    if (!text) {
      addLog("warn", "剪贴板为空");
      return;
    }
    const isConnectionString = /^https?:\/\//i.test(text) || (text.includes("#") && /^https?:\/\//i.test(text.split("#")[0]));
    if (isConnectionString) {
      const cfg = normalizeBridgeConfig(text, "");
      urlEl.value = cfg.url;
      tokenEl.value = cfg.token;
      setConnectionError("");
      addLog("info", "已粘贴并拆分：地址 " + cfg.url + "；令牌长度 " + cfg.token.length);
      refreshConnectionMode();
      return;
    }
    // 只有令牌：填入令牌框，保留当前地址
    tokenEl.value = text;
    setConnectionError("");
    addLog("warn", "剪贴板看起来只有令牌，已填入令牌框；地址请手动确认");
    refreshConnectionMode();
  };

  const saveBridgeConfig = () => {
    const urlEl = document.getElementById("wt-bridge-url");
    const tokenEl = document.getElementById("wt-bridge-token");
    const cfg = normalizeBridgeConfig(urlEl ? urlEl.value : "", tokenEl ? tokenEl.value : "");
    if (cfg.corrected) {
      addLog("warn", "检测到连接串被粘在令牌框，已自动拆分");
    }
    let parsed = null;
    try {
      parsed = new URL(cfg.url);
    } catch {
      setConnectionError("地址格式无效：" + cfg.url);
      addLog("error", "地址格式无效: " + cfg.url);
      return;
    }
    const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
    if (loopback && cfg.token) {
      setConnectionError("地址仍是本机回环 127.0.0.1，但已填令牌；局域网请填主机 IP");
      addLog("error", "地址仍是本机回环，但已填令牌；局域网请把地址改成主机 IP");
      return;
    }
    if (!loopback && !cfg.token) {
      setConnectionError("局域网地址需要令牌，请粘贴主机面板的令牌");
      addLog("error", "局域网地址需要令牌，请粘贴主机面板的令牌");
      return;
    }

    state.bridgeUrl = cfg.url;
    state.bridgeToken = cfg.token;
    state.authFailed = false;
    state.bridgeConnected = false;
    GM_setValue(BRIDGE_URL_KEY, cfg.url);
    GM_setValue(BRIDGE_TOKEN_KEY, cfg.token);
    setConnectionError("");
    fillConnectionInputs();
    addLog("info", "连接已保存：目标 " + cfg.url + "；令牌长度 " + cfg.token.length);
    refreshAll();
    startBridgePolling();
  };

  const probeHealthAtUrl = (baseUrl) =>
    new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "GET",
        url: baseUrl + "/api/health",
        timeout: 1200,
        onload: (res) => {
          let j = null;
          try { j = JSON.parse(res.responseText || "{}"); } catch {}
          resolve(j && j.app === "web-transporter" ? j : null);
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    });

  // PS 面板在端口冲突后可能手动切到备用端口。本机模式下自动探测候选端口，
  // 找到本软件的桥接后更新当前地址；LAN 模式保持用户配置的地址不动。
  const discoverLocalBridgeUrl = async () => {
    if (state.lanEnabled && !isLocalBridgeUrl(getBridgeUrl())) return "";
    const current = getBridgeUrl();
    const candidates = BRIDGE_PORT_CANDIDATES
      .map((port) => "http://127.0.0.1:" + port)
      .filter((url) => url !== current);
    const results = await Promise.all(candidates.map(async (url) => ({
      url,
      health: await probeHealthAtUrl(url),
    })));
    const found = results.find((item) => item.health);
    return found ? found.url : "";
  };

  const adoptDiscoveredLocalBridge = async () => {
    const discovered = await discoverLocalBridgeUrl();
    if (!discovered) return false;
    state.bridgeUrl = discovered;
    state.authFailed = false;
    setConnectionError("");
    setPortConflict("");
    // 401/403 曾让轮询停在旧端口；发现备用端口后要把健康轮询重新拉起来。
    if (!healthPollTimer) startBridgePolling();
    return true;
  };

  const probePortOccupied = () =>
    new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "GET",
        url: getBridgeUrl() + "/api/health",
        timeout: 2000,
        onload: (res) => {
          let j = null;
          try { j = JSON.parse(res.responseText || "{}"); } catch {}
          const port = (() => {
            try { return new URL(getBridgeUrl()).port || "19001"; } catch { return "19001"; }
          })();
          resolve(j && j.app === "web-transporter" ? "" : "端口 " + port + " 被其他程序占用（对面不是 Web Transporter）");
        },
        onerror: () => resolve(""),
        ontimeout: () => resolve(""),
      });
    });

  const setPortConflict = (msg) => {
    const next = msg || "";
    if (state.portConflict === next) return;
    state.portConflict = next;
    const el = document.getElementById("wt-port-conflict");
    if (el) {
      el.textContent = next;
      el.style.display = next ? "block" : "none";
    }
    if (next) {
      addLog("error", next + "。已停止连接，避免把图片发给别的程序；请关闭占用该端口的程序或改用其他端口。");
    }
  };

  const checkBridgeHealth = async () => {
    if (state.lanEnabled && !isLanConfigured()) {
      state.bridgeConnected = false;
      refreshSendToPSArea();
      return;
    }
    try {
      const data = await bridgeFetch("/api/health");
      // 身份校验：对面必须是本软件，否则视为端口被占用，绝不发送图片
      if (data && data.ok && data.app !== "web-transporter") {
        if (await adoptDiscoveredLocalBridge()) {
          return checkBridgeHealth();
        }
        setPortConflict("端口 " + (data.port || 19001) + " 被其他程序占用（对面不是 Web Transporter）");
        state.bridgeConnected = false;
        healthFailCount = 0;
        uninstallDownloadHooks();
        uninstallContextMenuHooks();
        refreshSendToPSArea();
        return;
      }
      if (state.portConflict) setPortConflict("");
      healthFailCount = 0;
      const wasConnected = state.bridgeConnected;
      state.bridgeConnected = Boolean(data && data.ok);
      state.psOnline = Boolean(data && data.psOnline);
      state.psLastSeenMs = data && typeof data.psLastSeenMs === "number" ? data.psLastSeenMs : null;
      if (state.bridgeConnected !== wasConnected) {
        if (state.bridgeConnected) {
          addLog("success", "主机已连接 (端口 " + (data.port || 19001) + "，模式 " + (data.mode === "lan" ? "局域网" : "本机") + ")");
          refreshCacheInfo();
          // Auto-install download hooks if enabled
          if (state.downloadInterceptEnabled) {
            installDownloadHooks();
          }
          // Auto-install context menu hooks if enabled
          if (state.contextMenuInterceptEnabled) {
            installContextMenuHooks();
          }
        } else {
          addLog("warn", "主机连接断开");
          uninstallDownloadHooks();
          uninstallContextMenuHooks();
        }
        refreshSendToPSArea();
      }
      // 每次轮询都刷新状态区：PS 面板在线/离线、秒数要跟着心跳走，
      // 不能只在"连接状态变化"时刷新（否则要手动刷新网页才更新）。
      refreshSendToPSArea();
    } catch (err) {
      if (await adoptDiscoveredLocalBridge()) {
        return checkBridgeHealth();
      }
      const occupied = await probePortOccupied();
      if (occupied) {
        state.bridgeConnected = false;
        uninstallDownloadHooks();
        uninstallContextMenuHooks();
        setPortConflict(occupied);
        refreshSendToPSArea();
        return;
      }
      healthFailCount++;
      if (healthFailCount >= 2 && state.bridgeConnected) {
        state.bridgeConnected = false;
        addLog("warn", "主机连接断开 (连续 2 次超时)");
        uninstallDownloadHooks();
        uninstallContextMenuHooks();
        refreshSendToPSArea();
      }
    }
  };

  const ackTask = async (taskId, claimToken, status) => {
    if (!claimToken || state.authFailed) return;
    try {
      await bridgeFetch("/api/task-ack", {
        method: "POST",
        body: JSON.stringify({ taskId, claimToken, status }),
        timeout: 8000,
      }, 0);
    } catch (err) {
      if (err.status !== 401 && err.status !== 403) {
        addLog("warn", "任务确认失败: " + (err.message || "未知错误"));
      }
    }
  };

  const pollLatestTask = async () => {
    if (!state.bridgeConnected) return;
    let claimed = null;
    try {
      const data = await bridgeFetch("/api/latest-task?consumer=" + encodeURIComponent(CONSUMER_KEY) + "&claim=1");
      const task = data && data.task;
      if (!task) return;

      claimed = { taskId: task.taskId, claimToken: data.claimToken || "" };
      state.hasReceivedTask = true;

      // Update image info
      if (task.imageBase64) {
        const mimeType = task.imageMimeType || "image/png";
        const blob = base64ToBlob(task.imageBase64, mimeType);
        const blobUrl = URL.createObjectURL(blob);

        // Revoke old blob URL
        if (state.imageInfo && state.imageInfo.blobUrl) {
          URL.revokeObjectURL(state.imageInfo.blobUrl);
        }

        state.imageInfo = {
          name: task.imageName || "selection.png",
          size: blob.size,
          width: task.imageWidth || 0,
          height: task.imageHeight || 0,
          blobUrl: blobUrl,
          blob: blob,
          dataUrl: "data:" + mimeType + ";base64," + task.imageBase64,
        };

        // Update preview image
        const imgEl = document.getElementById("wt-prep-img");
        if (imgEl) imgEl.src = blobUrl;
      }

      // Quick paste: data is now ready in prep area.
      // Actual clipboard injection happens on next user mousedown (has gesture).

      const imgInfo = state.imageInfo;
      const dimStr = (imgInfo && imgInfo.width && imgInfo.height) ? " " + imgInfo.width + "x" + imgInfo.height : "";
      const sizeStr = imgInfo ? " / " + formatSize(imgInfo.size) : "";
      const nameStr = imgInfo ? (imgInfo.name || "未命名") : "(无图片)";
      addLog("info", "收到 PS 图片: " + nameStr + dimStr + sizeStr);
      // 从 PS 收到的图片不属于“发送历史”，只显示在预备区
      state.lastTransmission = { time: formatTime(), size: state.imageInfo ? state.imageInfo.size : 0 };
      refreshAll();

      if (claimed) await ackTask(claimed.taskId, claimed.claimToken, "ok");
    } catch (err) {
      if (claimed) await ackTask(claimed.taskId, claimed.claimToken, "failed");
      // Silent fail for polling — connection issues handled by health check
    }
  };

  const pollProbe = async () => {
    if (!state.bridgeConnected || state.authFailed) return;
    try {
      const data = await bridgeFetch("/api/probe?consumer=" + encodeURIComponent(CONSUMER_KEY), { timeout: 8000 }, 0);
      const probe = data && data.probe;
      if (!probe || !probe.probeId) return;
      await bridgeFetch("/api/probe-ack", {
        method: "POST",
        body: JSON.stringify({ probeId: probe.probeId, clientId: CONSUMER_KEY, hostname: "browser" }),
        timeout: 8000,
      }, 0);
    } catch {
      // 探针失败不影响主流程
    }
  };

  const sendPresence = async () => {
    if (!state.bridgeConnected || state.authFailed) return;
    try {
      await bridgeFetch("/api/presence", {
        method: "POST",
        body: JSON.stringify({
          clientId: CONSUMER_KEY,
          hostname: "browser",
          version: SCRIPT_VERSION,
          mode: isLanMode() ? "lan" : "local",
          browser: (navigator.userAgent || "").slice(0, 80),
        }),
        timeout: 3000,
      }, 0);
    } catch {
      // 心跳失败不改变连接状态，健康检查负责判定
    }
  };

  const setClipboardStatus = (type, text) => {
    const el = document.getElementById("wt-clipboard-status");
    if (!el) return;
    el.textContent = text;
    el.className = "wt-clipboard-status wt-clipboard-" + type;
    el.style.display = "block";
  };

  const clearPrepArea = () => {
    if (state.imageInfo && state.imageInfo.blobUrl) {
      URL.revokeObjectURL(state.imageInfo.blobUrl);
    }
    state.imageInfo = null;
    state.hasReceivedTask = false;
    _lastClipboardFingerprint = "";
    const imgEl = document.getElementById("wt-prep-img");
    if (imgEl) imgEl.src = "";
    const statusEl = document.getElementById("wt-clipboard-status");
    if (statusEl) statusEl.style.display = "none";
    addLog("info", "预备区已重置");
    refreshAll();
  };

  const pasteAndSend = async () => {
    addLog("info", "正在从剪贴板读取图片...");

    // Try clipboard-read API first
    let imageBlob = null;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.read === "function") {
        const clipboardItems = await navigator.clipboard.read();
        for (const item of clipboardItems) {
          for (const type of item.types) {
            if (type.startsWith("image/")) {
              imageBlob = await item.getType(type);
              break;
            }
          }
          if (imageBlob) break;
        }
      }
    } catch (clipErr) {
      addLog("warn", "剪贴板读取权限未授予，尝试 paste 事件降级: " + (clipErr.message || ""));
    }

    // Fallback: listen for paste event once
    if (!imageBlob) {
      addLog("info", "请按 Ctrl+V 粘贴图片（等待 5 秒）...");
      imageBlob = await new Promise((resolve) => {
        let settled = false;
        const cleanup = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          document.removeEventListener("paste", handler);
        };
        const timeout = setTimeout(() => {
          cleanup();
          resolve(null);
        }, 5000);
        const handler = (e) => {
          const items = e.clipboardData && e.clipboardData.items;
          if (!items) return;
          for (const item of items) {
            if (item.type.startsWith("image/")) {
              e.preventDefault();
              const file = item.getAsFile();
              cleanup();
              resolve(file);
              return;
            }
          }
        };
        document.addEventListener("paste", handler);
      });
    }

    if (!imageBlob) {
      addLog("error", "未检测到剪贴板图片。请先在网页图片上右键 → 复制图片，再点击此按钮。");
      refreshAll();
      return;
    }

    try {
      const base64 = await blobToBase64(imageBlob);
      const payload = {
        taskId: "web-paste-" + Date.now(),
        source: "web-clipboard-paste",
        createdAt: Date.now(),
        imageBase64: base64,
        imageMimeType: imageBlob.type || "image/png",
        imageName: buildSendName("", imageBlob.type),
        displaySourceUrl: location.href,
      };
      // Get image dimensions if possible
      try {
        const bmp = await createImageBitmap(imageBlob);
        payload.imageWidth = bmp.width;
        payload.imageHeight = bmp.height;
        bmp.close();
      } catch { /* ignore dimension errors */ }

      await postResult(payload);
      const sizeStr = formatSize(imageBlob.size);
      addLog("success", "粘贴发送 已发送到 PS: " + payload.imageName + " (" + sizeStr + ")");
      addHistory("粘贴发送", payload.imageName + " / " + sizeStr, imageBlob);
      state.lastTransmission = { time: formatTime(), size: imageBlob.size };
    } catch (err) {
      const reason = err.message || "未知错误";
      addHistory("粘贴发送（失败）", (imageBlob ? formatSize(imageBlob.size) : ""), imageBlob, true, reason);
      addLog("error", "粘贴发送失败: " + reason);
    }
    refreshAll();
  };

  const startBridgePolling = () => {
    stopBridgePolling();
    checkBridgeHealth();
    healthPollTimer = setInterval(checkBridgeHealth, HEALTH_POLL_MS);
    taskPollTimer = setInterval(pollLatestTask, TASK_POLL_MS);
    // 独立的重绘节拍：即使健康请求路径异常，状态区也能跟着心跳更新
    if (uiTickTimer) clearInterval(uiTickTimer);
    uiTickTimer = setInterval(() => {
      try { refreshSendToPSArea(); } catch { /* 忽略 */ }
    }, 3000);
    presencePollTimer = setInterval(sendPresence, PRESENCE_POLL_MS);
    probePollTimer = setInterval(pollProbe, PROBE_POLL_MS);
    sendPresence();
  };

  const stopBridgePolling = () => {
    if (healthPollTimer) { clearInterval(healthPollTimer); healthPollTimer = null; }
    if (taskPollTimer) { clearInterval(taskPollTimer); taskPollTimer = null; }
    if (presencePollTimer) { clearInterval(presencePollTimer); presencePollTimer = null; }
    if (probePollTimer) { clearInterval(probePollTimer); probePollTimer = null; }
    if (uiTickTimer) { clearInterval(uiTickTimer); uiTickTimer = null; }
  };

  // ---- Quick Paste (write to system clipboard, let user Ctrl+V) ----
  const updateQuickPasteState = (enabled) => {
    state.quickPasteEnabled = enabled;
    persistQuickPaste(enabled);
    document.querySelectorAll("#wt-toggle-quick-paste input, #wt-toggle-quick-paste-setting input").forEach((el) => {
      el.checked = enabled;
    });
    addLog("info", "快速粘贴: " + (enabled ? "已启用" : "已停用"));
  };

  const writePrepToClipboard = async () => {
    if (!(state.imageInfo && state.imageInfo.blob)) {
      addLog("warn", "没有可注入的图片");
      return;
    }

    try {
      const blob = state.imageInfo.blob;
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
      addLog("success", "已注入剪贴板: 图片 → 请 Ctrl+V 粘贴");
      setClipboardStatus("ok", "剪贴板内容已更新，准备粘贴");
      refreshAll();
    } catch (err) {
      addLog("warn", "注入剪贴板失败: " + (err.message || String(err)));
      setClipboardStatus("fail", "内容注入剪贴板失败，请手动注入");
      _lastClipboardFingerprint = ""; // Allow retry on next mousedown
    }
  };

  // ---- Binary helpers ----
  const base64ToBlob = (base64, mimeType) => {
    const byteChars = atob(base64);
    const byteArrays = [];
    for (let offset = 0; offset < byteChars.length; offset += 512) {
      const slice = byteChars.slice(offset, offset + 512);
      const byteNumbers = new Array(slice.length);
      for (let i = 0; i < slice.length; i++) {
        byteNumbers[i] = slice.charCodeAt(i);
      }
      byteArrays.push(new Uint8Array(byteNumbers));
    }
    return new Blob(byteArrays, { type: mimeType });
  };

  const blobToBase64 = (blob) => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result;
        const commaIdx = dataUrl.indexOf(",");
        resolve(dataUrl.slice(commaIdx + 1));
      };
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.readAsDataURL(blob);
    });
  };

  // ---- Download Intercept ----
  let interceptHooksInstalled = false;
  let interceptCleanupFns = [];
  let iframeObserver = null;
  let downloadIframeCount = 0;
  let blobMap = null; // 下载拦截的共享 blob 缓存（顶层 + 同源 iframe）；拖拽发送也复用（命中免重新 fetch）

  const IMAGE_MIME_PATTERN = /^image\/(png|jpeg|jpg|webp|gif|bmp|tiff?)$/i;
  // URL 扩展名启发式：同步预判链接是否像图片下载（与 IMAGE_MIME_PATTERN 的扩展名集合对齐）
  const IMAGE_EXT_PATTERN = /\.(png|jpe?g|webp|gif|bmp|tiff?)(\?[^#]*)?(#.*)?$/i;
  const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;

  // 把 6 个下载钩子装进指定 window（顶层 frame 或同源 iframe）。
  // 返回该 window 对应的清理函数数组。
  const installHooksInWindow = (win, blobMap) => {
    const cleanups = [];
    const doc = win.document;
    if (win.__wtDlInstalledDoc === doc) return [];
    win.__wtDlInstalledDoc = doc;
    const URL_ = win.URL;
    const Anchor = win.HTMLAnchorElement;

    // Hook 1: URL.createObjectURL — intercept blob URLs
    const origCreateObjectURL = URL_.createObjectURL.bind(URL_);
    URL_.createObjectURL = function (blob) {
      const url = origCreateObjectURL(blob);
      if (blob && IMAGE_MIME_PATTERN.test(blob.type)) {
        blobMap.set(url, blob);
      }
      return url;
    };
    cleanups.push(() => {
      URL_.createObjectURL = origCreateObjectURL;
    });

    // Hook 2: URL.revokeObjectURL — cleanup blob tracking
    const origRevokeObjectURL = URL_.revokeObjectURL.bind(URL_);
    URL_.revokeObjectURL = function (url) {
      blobMap.delete(url);
      return origRevokeObjectURL(url);
    };
    cleanups.push(() => {
      URL_.revokeObjectURL = origRevokeObjectURL;
    });

    // Helper: try to intercept an anchor's download
    const tryInterceptAnchor = (anchor) => {
      if (!state.downloadInterceptEnabled || !state.bridgeConnected) return false;
      const href = String(anchor.href || "").trim();
      const download = String(anchor.download || "").trim();

      // Try blob URL first
      if (href.startsWith("blob:")) {
        // Check our blob cache first (for blobs created after hooks installed)
        const cachedBlob = blobMap.get(href);
        if (cachedBlob && IMAGE_MIME_PATTERN.test(cachedBlob.type)) {
          captureAndSendDownload(cachedBlob, download || "download.png");
          return false; // side-channel only; keep browser download
        }
        // Blob not in cache (created before hooks) — fetch it directly
        captureAndSendDownloadFromBlobUrl(href, download || "download.png");
        return false; // side-channel only; keep browser download
      }

      // Try direct URL fetch — 只有"明确像图片下载"的链接才拦截，避免吞掉普通导航
      const looksLikeImageDownload = download !== "" || IMAGE_EXT_PATTERN.test(href);
      if (href && /^https?:\/\//.test(href) && looksLikeImageDownload) {
        captureAndSendDownloadFromUrl(href, download);
        return false; // side-channel only; keep browser download
      }

      return false;
    };

    // Hook 3: HTMLAnchorElement.click — direct .click() calls
    const origAnchorClick = Anchor.prototype.click;
    Anchor.prototype.click = function () {
      if (tryInterceptAnchor(this)) return;
      return origAnchorClick.call(this);
    };
    cleanups.push(() => {
      Anchor.prototype.click = origAnchorClick;
    });

    // Hook 4: HTMLAnchorElement.dispatchEvent — synthetic click events (React/Vue)
    const origAnchorDispatchEvent = Anchor.prototype.dispatchEvent;
    Anchor.prototype.dispatchEvent = function (event) {
      if (event && event.type === "click") {
        if (tryInterceptAnchor(this)) return true;
      }
      return origAnchorDispatchEvent.call(this, event);
    };
    cleanups.push(() => {
      Anchor.prototype.dispatchEvent = origAnchorDispatchEvent;
    });

    // Hook 5: Global click listener — catches physical user clicks on <a> elements
    const onGlobalClick = (event) => {
      const target = event.target;
      if (!target) return;
      let anchor = null;
      if (target instanceof Anchor) {
        anchor = target;
      } else if (target.closest) {
        anchor = target.closest("a");
      }
      if (anchor) {
        if (tryInterceptAnchor(anchor)) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
        }
      }
    };
    doc.addEventListener("click", onGlobalClick, true); // capture phase
    cleanups.push(() => {
      doc.removeEventListener("click", onGlobalClick, true);
    });

    // Hook 6: 下载按钮点击拦截（Gemini 等非 <a> 下载按钮）
    // Gemini 下载不经过 <a>，而是通过按钮点击走隔离流程；图片 blob 已被 Hook 1 缓存。
    // 仅追加"发送到 PS"链路，不阻止浏览器原生下载（用户期望保留下载行为）。
    const onDownloadButtonClick = (event) => {
      if (!state.downloadInterceptEnabled || !state.bridgeConnected) return;
      const target = event.target;
      if (!target || !target.closest) return;

      // 1. 匹配下载按钮：内联按钮（mat-icon/testid）+ 灯箱菜单项（menuitem 内含 download 图标）
      let dlBtn = target.closest(
        "mat-icon[data-mat-icon-name='download'], " +
        "[data-test-id='download-generated-image-button'], " +
        "[data-test-id='image-download-button']"
      );
      let isMenuDownload = false;
      if (!dlBtn) {
        const menuItem = target.closest("button[role='menuitem']");
        if (menuItem && menuItem.querySelector("mat-icon[data-mat-icon-name='download'], gem-icon[fonticonname='download']")) {
          dlBtn = menuItem;
          isMenuDownload = true;
        }
      }
      if (!dlBtn) return;

      // 2. 图片定位
      let img = null;
      if (isMenuDownload) {
        // 灯箱「更多选项」菜单：菜单 overlay 与灯箱 overlay 分离，直接查灯箱里的 blob 图
        img = document.querySelector("expansion-dialog img[src^='blob:'], mat-dialog-container img[src^='blob:']");
      } else {
        // 内联/展开按钮：从按钮往上找最近的含 blob 图的祖先
        // （Gemini 反复改 class，故用「含 blob img」判断而非固定 class）
        let node = dlBtn;
        for (let i = 0; i < 15 && node && node !== document.documentElement; i++, node = node.parentElement) {
          const found = node.querySelector("img[src^='blob:']");
          if (found) { img = found; break; }
        }
      }
      if (!img) return;

      // 3. 发送到 PS（不 preventDefault，保留浏览器原生下载）
      const blob = blobMap.get(img.src);
      if (blob && IMAGE_MIME_PATTERN.test(blob.type)) {
        const ext = blob.type === "image/png" ? "png" : "jpg";
        addLog("info", "[钩子] 下载按钮点击，追加发送到 PS (" + formatSize(blob.size) + ")");
        captureAndSendDownload(blob, "download-" + Date.now() + "." + ext);
      } else {
        addLog("info", "[钩子] 下载按钮点击（blob 未缓存），从 Blob URL 获取");
        captureAndSendDownloadFromBlobUrl(img.src, "download-" + Date.now() + ".png");
      }
    };
    doc.addEventListener("click", onDownloadButtonClick, true);
    cleanups.push(() => {
      doc.removeEventListener("click", onDownloadButtonClick, true);
      if (win.__wtDlInstalledDoc === doc) win.__wtDlInstalledDoc = null;
    });

    return cleanups;
  };

  // 尝试给单个同源 iframe 注入钩子（跨域 iframe 的 contentDocument 为 null，会自动跳过）
  // 用 document 记录而不是布尔标记：iframe 导航/换 document 后旧监听会消失，必须重挂
  const hookIframe = (iframe, blobMap) => {
    if (!iframe) return;

    const tryHook = () => {
      let doc = null;
      let win = null;
      try {
        doc = iframe.contentDocument;
        win = iframe.contentWindow;
      } catch (e) {
        return;
      }
      if (!doc || !win) return; // 跨域或尚未加载完成
      if (iframe.__wtDoc === doc) return; // 同一 document 已挂载
      const cleanups = installHooksInWindow(win, blobMap);
      if (!cleanups.length) {
        iframe.__wtDoc = doc; // 该 window/document 已经装过，避免重复钩子
        return;
      }
      iframe.__wtDoc = doc;
      interceptCleanupFns.push(...cleanups);
      downloadIframeCount++;
      addLog("info", "[钩子] 已注入同源 iframe #" + downloadIframeCount + ": " + String(iframe.getAttribute("src") || "").slice(0, 60));
    };

    if (!iframe.__wtLoadBound) {
      iframe.__wtLoadBound = true;
      const onLoad = () => {
        iframe.__wtDoc = null; // 导航后强制重挂
        tryHook();
      };
      iframe.addEventListener("load", onLoad);
      interceptCleanupFns.push(() => {
        iframe.removeEventListener("load", onLoad);
        iframe.__wtLoadBound = false;
        iframe.__wtDoc = null;
      });
    }

    tryHook(); // 若 iframe 已加载完成则立即注入
  };

  const hookExistingIframes = (blobMap) => {
    const iframes = document.querySelectorAll("iframe");
    iframes.forEach((f) => hookIframe(f, blobMap));
  };

  const startIframeObserver = (blobMap) => {
    if (iframeObserver) return;
    iframeObserver = new MutationObserver((muts) => {
      for (const m of muts) {
        m.addedNodes.forEach((node) => {
          if (node.nodeName === "IFRAME") {
            hookIframe(node, blobMap);
          } else if (node.querySelectorAll) {
            node.querySelectorAll("iframe").forEach((f) => hookIframe(f, blobMap));
          }
        });
      }
    });
    iframeObserver.observe(document.documentElement || document.body, { childList: true, subtree: true });
  };

  const installDownloadHooks = () => {
    if (interceptHooksInstalled) return;
    interceptHooksInstalled = true;

    // Shared blob cache（跨顶层 frame 与所有同源 iframe 共享）
    blobMap = new Map();
    downloadIframeCount = 0;

    // 顶层 frame
    interceptCleanupFns.push(...installHooksInWindow(window, blobMap));

    // 现有 + 后续动态添加的同源 iframe
    hookExistingIframes(blobMap);
    startIframeObserver(blobMap);

    addLog("info", "下载拦截已安装（iframe × " + downloadIframeCount + "）");
  };

  const uninstallDownloadHooks = () => {
    interceptHooksInstalled = false;
    if (iframeObserver) {
      iframeObserver.disconnect();
      iframeObserver = null;
    }
    document.querySelectorAll("iframe").forEach((f) => { f.__wtDoc = null; });
    for (const cleanup of interceptCleanupFns.reverse()) {
      try { cleanup(); } catch {}
    }
    interceptCleanupFns = [];
    blobMap = null;
    downloadIframeCount = 0;
    addLog("info", "下载拦截已卸载");
  };

  // ---- Context Menu Intercept（右键图片拦截，独立开关，与下载拦截解耦）----
  let contextMenuHooksInstalled = false;
  let contextMenuCleanupFns = [];
  let contextMenuIframeObserver = null;
  let contextMenuIframeCount = 0;

  const installContextMenuInWindow = (win) => {
    const cleanups = [];
    const doc = win.document;
    if (win.__wtCtxInstalledDoc === doc) return [];
    win.__wtCtxInstalledDoc = doc;

    const onContextMenu = (event) => {
      if (!state.contextMenuInterceptEnabled || !state.bridgeConnected) return;
      const target = event.target;
      if (!target || !target.closest) return;
      if (target.closest("#wt-panel-root, #wt-image-lightbox")) return; // 排除自身面板和全屏预览
      const path = event.composedPath ? event.composedPath() : [];
      const img = target.closest("img") || path.find((node) => node && node.tagName === "IMG");
      if (!img) {
        // 只对"看起来是图片区域"的目标记录，避免在空白处右键刷屏
        const media = target.closest("picture, canvas, [class*='image'], [class*='img']");
        if (media) {
          addLog("info", "[右键] 目标不是 <img>: " + media.tagName.toLowerCase() + "." + String(media.className || "").slice(0, 60));
        }
        return;
      }
      const src = String(img.src || "").trim();
      if (!src) return;

      if (src.startsWith("blob:")) {
        const cachedBlob = blobMap ? blobMap.get(src) : null;
        if (cachedBlob && IMAGE_MIME_PATTERN.test(cachedBlob.type)) {
          const ext = cachedBlob.type === "image/png" ? "png" : "jpg";
          addLog("info", "[右键] 右键图片，追加发送到 PS (" + formatSize(cachedBlob.size) + ")");
          captureAndSendDownload(cachedBlob, "contextmenu-" + Date.now() + "." + ext, "右键拦截");
        } else {
          addLog("info", "[右键] 右键图片（blob 未缓存），从 Blob URL 获取");
          captureAndSendDownloadFromBlobUrl(src, "contextmenu-" + Date.now() + ".png", "右键拦截");
        }
      } else if (/^https?:\/\//.test(src)) {
        addLog("info", "[右键] 右键图片，从 URL 获取");
        captureAndSendDownloadFromUrl(src, undefined, "右键拦截");
      }
    };
    doc.addEventListener("contextmenu", onContextMenu, true);
    cleanups.push(() => {
      doc.removeEventListener("contextmenu", onContextMenu, true);
      if (win.__wtCtxInstalledDoc === doc) win.__wtCtxInstalledDoc = null;
    });

    return cleanups;
  };

  const hookContextMenuIframe = (iframe) => {
    if (!iframe) return;

    const tryHook = () => {
      let doc = null;
      let win = null;
      try {
        doc = iframe.contentDocument;
        win = iframe.contentWindow;
      } catch (e) {
        return;
      }
      if (!doc || !win) return; // 跨域或尚未加载完成
      if (iframe.__wtCtxDoc === doc) return; // 同一 document 已挂载
      const cleanups = installContextMenuInWindow(win);
      if (!cleanups.length) {
        iframe.__wtCtxDoc = doc; // 该 window/document 已经装过，避免重复监听
        return;
      }
      iframe.__wtCtxDoc = doc;
      contextMenuCleanupFns.push(...cleanups);
      contextMenuIframeCount++;
      addLog("info", "[右键] 已挂载同源 iframe #" + contextMenuIframeCount + ": " + String(iframe.getAttribute("src") || "").slice(0, 60));
    };

    if (!iframe.__wtCtxLoadBound) {
      iframe.__wtCtxLoadBound = true;
      const onLoad = () => {
        iframe.__wtCtxDoc = null; // 导航后强制重挂
        tryHook();
      };
      iframe.addEventListener("load", onLoad);
      contextMenuCleanupFns.push(() => {
        iframe.removeEventListener("load", onLoad);
        iframe.__wtCtxLoadBound = false;
        iframe.__wtCtxDoc = null;
      });
    }

    tryHook(); // 若 iframe 已加载完成则立即注入
  };

  const hookExistingContextMenuIframes = () => {
    const iframes = document.querySelectorAll("iframe");
    iframes.forEach((f) => hookContextMenuIframe(f));
  };

  const startContextMenuIframeObserver = () => {
    if (contextMenuIframeObserver) return;
    contextMenuIframeObserver = new MutationObserver((muts) => {
      for (const m of muts) {
        m.addedNodes.forEach((node) => {
          if (node.nodeName === "IFRAME") {
            hookContextMenuIframe(node);
          } else if (node.querySelectorAll) {
            node.querySelectorAll("iframe").forEach((f) => hookContextMenuIframe(f));
          }
        });
      }
    });
    contextMenuIframeObserver.observe(document.documentElement || document.body, { childList: true, subtree: true });
  };

  const installContextMenuHooks = () => {
    if (contextMenuHooksInstalled) return;
    contextMenuHooksInstalled = true;

    contextMenuIframeCount = 0;
    contextMenuCleanupFns.push(...installContextMenuInWindow(window));
    hookExistingContextMenuIframes();
    startContextMenuIframeObserver();

    addLog("info", "右键拦截已安装（iframe × " + contextMenuIframeCount + "）");
  };

  const uninstallContextMenuHooks = () => {
    contextMenuHooksInstalled = false;
    if (contextMenuIframeObserver) {
      contextMenuIframeObserver.disconnect();
      contextMenuIframeObserver = null;
    }
    document.querySelectorAll("iframe").forEach((f) => { f.__wtCtxDoc = null; });
    for (const cleanup of contextMenuCleanupFns.reverse()) {
      try { cleanup(); } catch {}
    }
    contextMenuCleanupFns = [];
    contextMenuIframeCount = 0;
    addLog("info", "右键拦截已卸载");
  };

  const updateContextMenuInterceptState = (enabled) => {
    state.contextMenuInterceptEnabled = enabled;
    persistContextMenuIntercept(enabled);

    if (enabled && state.bridgeConnected) {
      installContextMenuHooks();
    } else if (!enabled) {
      uninstallContextMenuHooks();
    }
    refreshSendToPSArea();
    applyPanelVisibility();
  };

  // 同一张图被两条钩子重复捕获时只发第一条。
  // 现场证据：一次下载出现两行完全相同的"正在从 Blob URL 获取..."，PS 侧收到两张同名图。
  const SEND_DEDUPE_WINDOW_MS = 1500;
  const recentSendKeys = new Map();
  const isDuplicateSend = (key, label) => {
    const now = Date.now();
    for (const [k, t] of recentSendKeys) {
      if (now - t > SEND_DEDUPE_WINDOW_MS) recentSendKeys.delete(k);
    }
    const last = recentSendKeys.get(key);
    if (last && now - last <= SEND_DEDUPE_WINDOW_MS) {
      addLog("info", label + ": 跳过重复发送（同一张图 1.5 秒内已发过）");
      return true;
    }
    recentSendKeys.set(key, now);
    return false;
  };

  const captureAndSendDownload = async (blob, fileName, sourceLabel = "下载拦截", sourceUrl = "", nameOverride = "") => {
    const label = sourceLabel || "下载拦截";
    if (!state.bridgeConnected) {
      addLog("warn", label + ": 桥接未连接，跳过");
      return false;
    }

    const mimeType = blob.type || "image/png";
    if (!IMAGE_MIME_PATTERN.test(mimeType)) {
      addLog("warn", label + ": 非图片类型 (" + mimeType + ")，已忽略");
      return false;
    }
    // 统一命名：与 PS 图层名、缓存文件名保持一致
    fileName = nameOverride || buildSendName(sourceUrl, mimeType);

    if (isDuplicateSend("blob:" + blob.size + ":" + mimeType, label)) return false;

    addLog("info", label + ": 捕获到 " + fileName + " (" + formatSize(blob.size) + ")");
    try {
      const base64 = await blobToBase64(blob);
      let imageWidth = 0, imageHeight = 0;
      try {
        const bmp = await createImageBitmap(blob);
        imageWidth = bmp.width;
        imageHeight = bmp.height;
        bmp.close();
      } catch {}

      const payload = {
        taskId: "web-intercept-" + Date.now(),
        source: "web-download-intercept",
        createdAt: Date.now(),
        imageBase64: base64,
        imageMimeType: mimeType,
        imageName: fileName,
        imageWidth,
        imageHeight,
        displaySourceUrl: location.href,
      };

      await postResult(payload);
      addLog("success", label + " 已发送到 PS: " + fileName + " (" + formatSize(blob.size) + ")");
      addHistory(label, fileName + " / " + formatSize(blob.size), blob);
      state.lastTransmission = { time: formatTime(), size: blob.size };
      refreshAll();
      return true;
    } catch (err) {
      const reason = err.message || "未知错误";
      addLog("error", label + " 发送失败: " + reason);
      addHistory(label + "（失败）", fileName + " / " + formatSize(blob.size), blob, true, reason);
      refreshAll();
      return false;
    }
  };

  const captureAndSendDownloadFromBlobUrl = async (blobUrl, fileName, sourceLabel = "下载拦截") => {
    const label = sourceLabel || "下载拦截";
    if (!state.bridgeConnected) return false;

    addLog("info", label + ": 正在从 Blob URL 获取... " + shortenUrl(blobUrl));
    let blob = null;
    try {
      // 先 fetch：非严格 CSP 站点（即梦/liblib）能直接成功；
      // Gemini 等严格 CSP 页面 fetch(blob:) 会被 connect-src 拦截 → 回退 GM_xmlhttpRequest
      try {
        const response = await fetch(blobUrl);
        if (response.ok) {
          blob = await response.blob();
        }
      } catch (e) {
        // fetch(blob:) 被 CSP 拦截 → 回退 GM
      }

      if (!blob || blob.size === 0) {
        const response = await new Promise((resolve, reject) => {
          GM_xmlhttpRequest({
            method: "GET",
            url: blobUrl,
            responseType: "blob",
            timeout: 60000,
            onload: (r) => resolve(r),
            onerror: () => reject(new Error("Blob URL 请求失败")),
            ontimeout: () => reject(new Error("Blob URL 请求超时")),
          });
        });

        if (response.status !== 200) {
          addLog("warn", label + ": Blob URL 请求失败 (HTTP " + response.status + ")");
          return false;
        }
        blob = response.response;
      }

      if (!blob || blob.size === 0) {
        addLog("warn", label + ": Blob URL 返回空内容");
        return false;
      }
      const mimeType = blob.type || "image/png";
      if (!IMAGE_MIME_PATTERN.test(mimeType)) {
        addLog("warn", label + ": Blob 非图片类型 (" + mimeType + ")，已忽略");
        return false;
      }

      if (isDuplicateSend("url:" + blobUrl, label)) return false;

      // Now that we have the blob, reuse the same send logic
      addLog("info", label + ": 捕获到 " + fileName + " (" + formatSize(blob.size) + ") [blob-fetch]");
      const base64 = await blobToBase64(blob);
      let imageWidth = 0, imageHeight = 0;
      try {
        const bmp = await createImageBitmap(blob);
        imageWidth = bmp.width;
        imageHeight = bmp.height;
        bmp.close();
      } catch {}

      const payload = {
        taskId: "web-intercept-" + Date.now(),
        source: "web-download-intercept",
        createdAt: Date.now(),
        imageBase64: base64,
        imageMimeType: mimeType,
        imageName: fileName || "download-" + Date.now() + ".png",
        imageWidth,
        imageHeight,
        displaySourceUrl: location.href,
      };

      await postResult(payload);

      addLog("success", label + " 已发送到 PS: " + fileName + " / " + formatSize(blob.size));
      addHistory(label, fileName + " / " + formatSize(blob.size), blob);
      state.lastTransmission = { time: formatTime(), size: blob.size };
      refreshAll();
      return true;
    } catch (err) {
      const reason = err.message || "未知错误";
      addLog("error", label + " Blob 获取失败: " + reason);
      if (blob && blob.size > 0) {
        addHistory(label + "（失败）", fileName + " / " + formatSize(blob.size), blob, true, reason);
      }
      return false;
    }
  };

  const captureAndSendDownloadFromUrl = async (url, fileName, sourceLabel = "下载拦截") => {
    const label = sourceLabel || "下载拦截";
    // 兜底：任何来源的地址若残留网页源码实体（&amp;），先还原再请求
    url = decodeHtmlEntities(url).trim();
    if (!state.bridgeConnected) return false;
    if (isDuplicateSend("url:" + url, label)) return false;

    addLog("info", label + ": 正在从 URL 获取...");
    addLog("info", label + ": 请求地址 " + shortenUrl(url));
    let downloadName = "";
    let size = 0;
    let resultBlob = null;
    try {
      // Use GM_xmlhttpRequest for cross-origin support
      const response = await new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: "GET",
          url: url,
          responseType: "arraybuffer",
          headers: { Referer: location.href },
          timeout: 60000,
          onload: (r) => resolve(r),
          onerror: (e) => reject(new Error("请求失败")),
          ontimeout: () => reject(new Error("请求超时")),
        });
      });

      const headers = parseResponseHeaders(response.responseHeaders || "");
      const mimeType = (headers["content-type"] || "application/octet-stream").split(";")[0].trim();

      if (response.status !== 200) {
        addLog(
          "warn",
          label + ": URL 请求失败 (HTTP " + response.status + " · " + mimeType + ")" +
            " · 地址 " + shortenUrl(url, 180) +
            " · Referer " + shortenUrl(location.href, 80)
        );
        return false;
      }

      if (!IMAGE_MIME_PATTERN.test(mimeType)) {
        addLog("warn", label + ": URL 非图片类型 (" + mimeType + ")，已忽略");
        return false;
      }

      const buffer = response.response;
      size = buffer ? buffer.byteLength : 0;
      if (size === 0) {
        addLog("warn", label + ": URL 返回空内容");
        return false;
      }

      const bytes = new Uint8Array(buffer);
      let binary = "";
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64 = btoa(binary);

      downloadName = buildSendName(url, mimeType);
      // 保留一份 Blob，供发送历史与"重发"复用（原先这里引用了未定义的 blob，导致历史写不进去）
      resultBlob = new Blob([buffer], { type: mimeType });
      const payload = {
        taskId: "web-intercept-" + Date.now(),
        source: "web-download-intercept",
        createdAt: Date.now(),
        imageBase64: base64,
        imageMimeType: mimeType,
        imageName: downloadName,
        imageWidth: 0,
        imageHeight: 0,
        displaySourceUrl: location.href,
      };

      await postResult(payload);
      addLog("success", label + " 已发送到 PS: " + downloadName + " (" + formatSize(size) + ")");
      addHistory(label, downloadName + " / " + formatSize(size), resultBlob);
      state.lastTransmission = { time: formatTime(), size: size };
      refreshAll();
      return true;
    } catch (err) {
      const reason = err.message || "未知错误";
      addLog("error", label + " 发送失败: " + reason + " · 地址 " + shortenUrl(url, 180));
      if (resultBlob) {
        addHistory(label + "（失败）", downloadName + " / " + formatSize(size), resultBlob, true, reason);
      }
      return false;
    }
  };

  const parseResponseHeaders = (headersText) => {
    const headers = {};
    if (!headersText) return headers;
    const lines = headersText.split(/[\r\n]+/);
    for (const line of lines) {
      const sepIdx = line.indexOf(":");
      if (sepIdx > 0) {
        const key = line.slice(0, sepIdx).trim().toLowerCase();
        const value = line.slice(sepIdx + 1).trim();
        headers[key] = value;
      }
    }
    return headers;
  };

  // ---- Drop-to-send（拖拽返回图片：网页图片 / 本地文件 → 面板 → PS）----
  let dropFlashTimer = null;
  let lastDraggedImageUrl = "";

  const flashDropZone = (text, type) => {
    const zone = document.getElementById("wt-drop-zone");
    const textEl = document.getElementById("wt-drop-zone-text");
    if (!zone || !textEl) return;
    zone.classList.remove("wt-drop-zone-hover", "wt-drop-zone-success", "wt-drop-zone-error");
    textEl.textContent = text;
    if (type === "success") zone.classList.add("wt-drop-zone-success");
    else if (type === "error") zone.classList.add("wt-drop-zone-error");
    if (dropFlashTimer) clearTimeout(dropFlashTimer);
    dropFlashTimer = setTimeout(() => {
      dropFlashTimer = null;
      zone.classList.remove("wt-drop-zone-success", "wt-drop-zone-error");
      textEl.textContent = "拖拽到此处发送到 PS";
    }, 2000);
  };

  // dataTransfer 里的 text/html 是网页源码，属性值里的 & 会被写成 &amp;。
  // 直接拿去请求，参数名会变成 "amp;fm=..."，服务端返回 400（百度即如此）。
  const decodeHtmlEntities = (value) => {
    let s = String(value || "");
    for (let i = 0; i < 3 && /&amp;/i.test(s); i++) {
      s = s.replace(/&amp;/gi, "&");
    }
    return s
      .replace(/&#0*38;|&#x0*26;/gi, "&")
      .replace(/&quot;/gi, '"')
      .replace(/&apos;|&#0*39;|&#x0*27;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">");
  };

  // 从 dataTransfer 提取图片地址：text/uri-list → text/html 里的 <img src> → text/plain
  const extractImageUrl = (dt) => {
    const resolve = (value) => {
      const raw = decodeHtmlEntities(value).trim();
      if (!raw) return null;
      try { return new URL(raw, location.href).href; } catch { return null; }
    };
    // Prefer the real <img> inside text/html. A dragged linked image often has
    // text/uri-list pointing at the page, not the image.
    try {
      const html = dt.getData("text/html");
      if (html) {
        const m = html.match(/<img[^>]+(?:src|data-src)=["']([^"']+)["']/i);
        if (m && m[1]) return resolve(m[1]);
        const srcset = html.match(/<img[^>]+srcset=["']([^"']+)["']/i);
        if (srcset && srcset[1]) return resolve(srcset[1].split(",")[0].trim().split(/\s+/)[0]);
      }
    } catch {}
    try {
      const uri = dt.getData("text/uri-list");
      if (uri) {
        const url = uri.split(/[\r\n]+/).map((s) => s.trim()).find((s) => s && s.charAt(0) !== "#");
        if (url) return resolve(url);
      }
    } catch {}
    try {
      const plain = dt.getData("text/plain") || dt.getData("text/x-moz-url");
      if (plain) {
        const trimmed = plain.trim().split(/\s+/)[0];
        if (/^(https?:\/\/|blob:|data:|\/)/i.test(trimmed)) return resolve(trimmed);
      }
    } catch {}
    return null;
  };

  // data: URL → Blob（少数网站拖拽给的是内嵌 base64 的 data 地址）
  const dataUrlToBlob = (dataUrl) => {
    try {
      const commaIdx = dataUrl.indexOf(",");
      if (commaIdx < 0) return null;
      const meta = dataUrl.slice(0, commaIdx);
      const b64 = dataUrl.slice(commaIdx + 1);
      const mimeMatch = meta.match(/^data:([^;]+)/i);
      const mimeType = mimeMatch ? mimeMatch[1] : "image/png";
      if (!IMAGE_MIME_PATTERN.test(mimeType)) return null;
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Blob([bytes], { type: mimeType });
    } catch { return null; }
  };

  // 从 URL/MIME 推断展示文件名
  const inferDropFileName = (url, mimeType) => {
    const ext = (mimeType && mimeType.split("/")[1]) || "png";
    if (!url || url.startsWith("blob:") || url.startsWith("data:")) {
      return "drop-" + Date.now() + "." + ext;
    }
    const name = url.split("/").pop().split("?")[0];
    return name && name.indexOf(".") > 0 ? name : "drop-" + Date.now() + "." + ext;
  };

  const handleDropToSend = async (dt) => {
    if (!dt) {
      addLog("warn", "拖拽发送: 没有可读取的 dataTransfer");
      return;
    }
    // 同步提取（dataTransfer 在事件回调结束后会被浏览器清空，必须在首个 await 前取完）
    let file = null;
    if (dt.files && dt.files.length > 0) {
      file = dt.files[0];
    }
    const url = file ? null : (extractImageUrl(dt) || lastDraggedImageUrl);

    if (!state.bridgeConnected) {
      flashDropZone("主机未连接", "error");
      addLog("warn", "拖拽发送: 桥接未连接，无法发送");
      return;
    }

    // 1) 本地文件（资源管理器 / 桌面拖入）
    if (file) {
      if (!file.type || !file.type.startsWith("image/")) {
        flashDropZone("不是图片", "error");
        addLog("warn", "拖拽发送: 非图片文件，已忽略 (" + (file.type || "未知类型") + ")");
        return;
      }
      addLog("info", "拖拽发送: 本地文件 " + (file.name || "(未命名)") + " (" + formatSize(file.size || 0) + ")");
      const ok = await captureAndSendDownload(file, file.name || ("drop-" + Date.now() + ".png"), "拖拽发送");
      flashDropZone(ok ? "已发送到 PS" : "发送失败", ok ? "success" : "error");
      return;
    }

    // 2) 网页图片地址
    if (!url) {
      flashDropZone("未识别到图片", "error");
      addLog("warn", "拖拽发送: 未从拖拽内容中识别到图片");
      return;
    }

    addLog("info", "拖拽发送: 识别到图片地址，正在获取...");
    addLog("info", "拖拽发送: 取到地址 " + shortenUrl(url));
    let ok = false;
    if (url.startsWith("blob:")) {
      const cached = blobMap ? blobMap.get(url) : null;
      if (cached) {
        ok = await captureAndSendDownload(cached, "", "拖拽发送", url);
      } else {
        ok = await captureAndSendDownloadFromBlobUrl(url, inferDropFileName(url, null), "拖拽发送");
      }
    } else if (url.startsWith("data:")) {
      const blob = dataUrlToBlob(url);
      if (!blob) {
        flashDropZone("图片解析失败", "error");
        addLog("error", "拖拽发送: data 地址解析失败");
        return;
      }
      ok = await captureAndSendDownload(blob, "", "拖拽发送", url);
    } else if (/^https?:\/\//i.test(url)) {
      ok = await captureAndSendDownloadFromUrl(url, "", "拖拽发送");
    } else {
      flashDropZone("未识别的地址", "error");
      addLog("warn", "拖拽发送: 未识别的图片地址");
      return;
    }
    flashDropZone(ok ? "已发送到 PS" : "发送失败", ok ? "success" : "error");
  };

  const updateDownloadInterceptState = (enabled) => {
    state.downloadInterceptEnabled = enabled;
    persistDownloadIntercept(enabled);

    if (enabled && state.bridgeConnected) {
      installDownloadHooks();
    } else if (!enabled) {
      uninstallDownloadHooks();
    }
    refreshSendToPSArea();
  };

  // ---- Events ----
  let dragState = null;

  // ---- 截屏发送（Web → PS）：抓一帧，自绘选区，发送/拷贝/取消 ----
  let screenshotActive = false;

  const buildCaptureName = () => {
    let brand = "image";
    try {
      const host = String(location.hostname || "").replace(/^www\./i, "");
      const label = host
        .split(".")
        .filter(Boolean)
        .slice(0, 2)
        .join("_")
        .replace(/[^a-z0-9_]/gi, "")
        .toLowerCase()
        .slice(0, 16);
      if (label) brand = label;
    } catch {}
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, "0");
    const stamp =
      String(d.getFullYear()) + p2(d.getMonth() + 1) + p2(d.getDate()) +
      p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    return brand + "-capture-" + stamp + ".png";
  };

  const setShotStatus = (text, isWarn) => {
    const el = document.getElementById("wt-shot-status");
    if (el) {
      if (!text) {
        el.textContent = "";
        el.style.display = "none";
      } else {
        el.textContent = text;
        el.style.display = "block";
        el.style.color = isWarn ? "#fbbf24" : "#fca5a5";
      }
    }
    // 兜底：面板可能被隐藏/重建，再弹一个页面级提示，保证用户一定看得到
    if (text) showShotToast(text, isWarn);
  };

  const showShotToast = (text, isWarn) => {
    let toast = document.getElementById("wt-shot-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "wt-shot-toast";
      toast.style.cssText = [
        "position:fixed", "left:50%", "bottom:28px", "transform:translateX(-50%)",
        "z-index:2147483647", "max-width:min(560px,90vw)",
        "padding:10px 14px", "border-radius:8px",
        "background:rgba(24,28,34,.96)", "border:1px solid #4a3a1c",
        "font:12.5px/1.6 system-ui,sans-serif", "box-shadow:0 8px 28px rgba(0,0,0,.45)",
        "pointer-events:none", "display:none", "white-space:pre-wrap",
      ].join(";");
      document.body.appendChild(toast);
    }
    toast.textContent = text;
    toast.style.color = isWarn ? "#fbbf24" : "#fca5a5";
    toast.style.display = "block";
    if (toast._hideTimer) clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => { toast.style.display = "none"; }, 9000);
  };

  const startScreenshotFlow = async () => {
    if (screenshotActive) return;
    if (!state.bridgeConnected) {
      setShotStatus("桥接未连接：截屏拍下来也发不出去，请先连接桥接。", true);
      addLog("warn", "截屏发送: 桥接未连接，无法发送");
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      setShotStatus("当前浏览器不支持网页截屏。请用 Win+Shift+S 截图，再按 Ctrl+V 粘贴到 PS。", false);
      addLog("error", "截屏发送: 当前浏览器不支持网页截屏；请用 Win+Shift+S 截图后 Ctrl+V 粘贴");
      return;
    }
    screenshotActive = true;
    closeImageLightbox();
    if (panelRoot) panelRoot.style.display = "none";
    let stream = null;
    try {
      // 共享选择框可能被用户晾着不处理；给它一个上限，避免一直"没反应"
      const pick = navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 1 },
        audio: false,
        // Chrome 默认把"当前标签页"从共享列表里排除；显式要求包含并优先选中
        selfBrowserSurface: "include",
        preferCurrentTab: true,
      });
      const timeout = new Promise((_, reject) => {
        setTimeout(() => {
          const e = new Error("等待共享授权超时");
          e.name = "TimeoutError";
          reject(e);
        }, 120000);
      });
      stream = await Promise.race([pick, timeout]);
    } catch (err) {
      screenshotActive = false;
      if (panelRoot) panelRoot.style.display = "";
      const name = String((err && err.name) || "");
      const detail = String((err && err.message) || "");
      addLog("warn", "截屏发送: 未获得画面（" + (name || "未知") + " / " + (detail || "无详情") + "）");
      if (name === "NotAllowedError" || name === "AbortError") {
        setShotStatus("你取消了共享或拒绝了授权。想截当前页面时，请在弹窗里选「此标签页」。", true);
      } else if (name === "TimeoutError") {
        setShotStatus("等待共享授权超时，已退出截屏。请重新点「截屏」，并在弹窗里选「此标签页」。", true);
      } else if (!window.isSecureContext) {
        setShotStatus("当前页面不是 HTTPS，浏览器不允许截屏。请用 Win+Shift+S 截图后按 Ctrl+V 粘贴。", false);
      } else {
        setShotStatus("截屏启动失败（" + (detail || name || "未知原因") + "）；可改用 Win+Shift+S 后 Ctrl+V 粘贴。", false);
      }
      return;
    }
    setShotStatus("");
    try {
      const track = stream.getVideoTracks()[0];
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      await new Promise((r) => setTimeout(r, 120));
      const frame = document.createElement("canvas");
      frame.width = video.videoWidth || 0;
      frame.height = video.videoHeight || 0;
      if (!frame.width || !frame.height) throw new Error("没有拿到画面");
      frame.getContext("2d").drawImage(video, 0, 0);
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
      openScreenshotOverlay(frame);
    } catch (err) {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      screenshotActive = false;
      if (panelRoot) panelRoot.style.display = "";
      addLog("error", "截屏发送失败: " + ((err && err.message) || "未知错误"));
    }
  };

  const openScreenshotOverlay = (frame) => {
    let onKey = null, onMove = null, onUp = null;
    const close = () => {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      document.body.style.overflow = prevOverflow;
      screenshotActive = false;
      if (panelRoot) panelRoot.style.display = "";
    };

    const overlay = document.createElement("div");
    overlay.id = "wt-shot-overlay";
    overlay.style.cssText = [
      "position:fixed", "inset:0", "z-index:2147483646", "background:#0b0d10",
      "display:flex", "align-items:center", "justify-content:center",
      "cursor:crosshair", "user-select:none",
    ].join(";");

    const canvas = document.createElement("canvas");
    canvas.width = frame.width;
    canvas.height = frame.height;
    canvas.getContext("2d").drawImage(frame, 0, 0);
    canvas.style.cssText = "max-width:100vw;max-height:100vh;display:block;pointer-events:none";
    overlay.appendChild(canvas);

    const hint = document.createElement("div");
    hint.style.cssText = [
      "position:absolute", "top:12px", "left:50%", "transform:translateX(-50%)",
      "background:rgba(20,24,30,.92)", "color:#dbe6f2", "font:12px/1.5 system-ui,sans-serif",
      "padding:6px 12px", "border-radius:6px", "pointer-events:none",
    ].join(";");
    hint.textContent = "拖选要发送的范围 · Esc / 右键 / 双击取消";
    overlay.appendChild(hint);

    const sel = document.createElement("div");
    sel.style.cssText = [
      "position:absolute", "border:1px solid #4da3ff", "display:none",
      "box-shadow:0 0 0 9999px rgba(0,0,0,.45)", "pointer-events:none",
    ].join(";");
    overlay.appendChild(sel);

    // 放大镜：跟随光标，4 倍像素，带十字准星
    const MAG_SIZE = 140;
    const MAG_ZOOM = 4;
    const mag = document.createElement("div");
    mag.style.cssText = [
      "position:absolute", "width:" + MAG_SIZE + "px", "height:" + MAG_SIZE + "px",
      "border:1px solid #4da3ff", "border-radius:4px", "overflow:hidden",
      "background:#000", "box-shadow:0 4px 16px rgba(0,0,0,.6)",
      "pointer-events:none", "display:none",
    ].join(";");
    const magCanvas = document.createElement("canvas");
    magCanvas.width = MAG_SIZE;
    magCanvas.height = MAG_SIZE;
    magCanvas.style.cssText = "width:100%;height:100%;display:block;image-rendering:pixelated";
    mag.appendChild(magCanvas);
    overlay.appendChild(mag);

    const drawMagnifier = (clientX, clientY) => {
      const r = shown();
      if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) {
        mag.style.display = "none";
        return;
      }
      const scaleX = canvas.width / r.width;
      const scaleY = canvas.height / r.height;
      const px = (clientX - r.left) * scaleX;
      const py = (clientY - r.top) * scaleY;
      const srcSize = MAG_SIZE / MAG_ZOOM;
      const ctx = magCanvas.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, MAG_SIZE, MAG_SIZE);
      ctx.drawImage(
        canvas,
        Math.max(0, Math.round(px - srcSize / 2)),
        Math.max(0, Math.round(py - srcSize / 2)),
        srcSize, srcSize,
        0, 0, MAG_SIZE, MAG_SIZE,
      );
      // 十字准星
      ctx.strokeStyle = "rgba(255,80,80,.9)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(MAG_SIZE / 2, 0);
      ctx.lineTo(MAG_SIZE / 2, MAG_SIZE);
      ctx.moveTo(0, MAG_SIZE / 2);
      ctx.lineTo(MAG_SIZE, MAG_SIZE / 2);
      ctx.stroke();

      mag.style.display = "block";
      let left = clientX + 20;
      let top = clientY + 20;
      if (left + MAG_SIZE + 8 > window.innerWidth) left = clientX - MAG_SIZE - 20;
      if (top + MAG_SIZE + 8 > window.innerHeight) top = clientY - MAG_SIZE - 20;
      mag.style.left = Math.max(4, left) + "px";
      mag.style.top = Math.max(4, top) + "px";
    };

    const actions = document.createElement("div");
    actions.style.cssText = [
      "position:absolute", "display:none", "gap:6px", "padding:6px",
      "background:rgba(20,24,30,.96)", "border:1px solid #2f3a48", "border-radius:8px",
      "font:12px system-ui,sans-serif",
    ].join(";");
    const mkBtn = (text, primary) => {
      const b = document.createElement("button");
      b.textContent = text;
      b.style.cssText = [
        "padding:6px 12px", "border-radius:5px", "cursor:pointer", "font:12px system-ui,sans-serif",
        primary ? "background:#2f6fd0;color:#fff;border:1px solid #3c82ea" : "background:#28303a;color:#d4dde9;border:1px solid #3a4452",
      ].join(";");
      return b;
    };
    const btnSend = mkBtn("发送", true);
    const btnCopy = mkBtn("拷贝", false);
    const btnCancel = mkBtn("取消", false);
    actions.appendChild(btnSend);
    actions.appendChild(btnCopy);
    actions.appendChild(btnCancel);
    overlay.appendChild(actions);

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    let dragging = false;
    let startX = 0, startY = 0;
    let rectInfo = null; // {left,top,width,height} 相对画布显示区域
    const shown = () => canvas.getBoundingClientRect();

    const updateSel = (x, y) => {
      const r = shown();
      const left = Math.max(r.left, Math.min(x, startX));
      const top = Math.max(r.top, Math.min(y, startY));
      const right = Math.min(r.right, Math.max(x, startX));
      const bottom = Math.min(r.bottom, Math.max(y, startY));
      rectInfo = { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
      sel.style.display = "block";
      sel.style.left = rectInfo.left + "px";
      sel.style.top = rectInfo.top + "px";
      sel.style.width = rectInfo.width + "px";
      sel.style.height = rectInfo.height + "px";
      const scaleX = canvas.width / r.width;
      const scaleY = canvas.height / r.height;
      const px = Math.round((rectInfo.left - r.left) * scaleX);
      const py = Math.round((rectInfo.top - r.top) * scaleY);
      hint.textContent =
        "x:" + px + " y:" + py + " · " +
        Math.round(rectInfo.width) + "×" + Math.round(rectInfo.height) +
        " · Esc 取消";
    };

    const showActions = () => {
      const r = rectInfo;
      actions.style.display = "flex";
      const w = 220, h = 40;
      let left = r.left + r.width - w;
      let top = r.top + r.height + 8;
      if (top + h > window.innerHeight) top = r.top - h - 8;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      top = Math.max(8, Math.min(top, window.innerHeight - h - 8));
      actions.style.left = left + "px";
      actions.style.top = top + "px";
    };

    const cropBlob = () =>
      new Promise((resolve) => {
        const r = shown();
        const scaleX = canvas.width / r.width;
        const scaleY = canvas.height / r.height;
        const sx = Math.max(0, Math.round((rectInfo.left - r.left) * scaleX));
        const sy = Math.max(0, Math.round((rectInfo.top - r.top) * scaleY));
        const sw = Math.max(1, Math.round(rectInfo.width * scaleX));
        const sh = Math.max(1, Math.round(rectInfo.height * scaleY));
        const out = document.createElement("canvas");
        out.width = sw;
        out.height = sh;
        out.getContext("2d").drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
        out.toBlob((b) => resolve(b), "image/png");
      });

    // 动作条上的点击不能被遮罩的拖选逻辑吞掉
    actions.addEventListener("pointerdown", (e) => e.stopPropagation());
    actions.addEventListener("click", (e) => e.stopPropagation());

    btnSend.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        const r = shown();
        const scaleX = canvas.width / r.width;
        const scaleY = canvas.height / r.height;
        const sw = Math.round(rectInfo.width * scaleX);
        const sh = Math.round(rectInfo.height * scaleY);
        if (sw > 8000 || sh > 8000 || sw * sh > 64000000) {
          hint.textContent = "选区太大（" + sw + "×" + sh + "），请缩小范围再发送";
          hint.style.color = "#fca5a5";
          return;
        }
        const blob = await cropBlob();
        if (!blob) { addLog("error", "截屏发送: 裁剪失败"); return; }
        if (blob.size > 40 * 1024 * 1024) {
          hint.textContent = "截图超过 40MB（" + formatSize(blob.size) + "），请缩小范围";
          hint.style.color = "#fca5a5";
          return;
        }
        close();
        await captureAndSendDownload(blob, "", "截屏发送", "", buildCaptureName());
      } catch (err) {
        addLog("error", "截屏发送失败: " + ((err && err.message) || "未知错误"));
        close();
      }
    });
    btnCopy.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        const blob = await cropBlob();
        close();
        if (!blob) { addLog("error", "截屏拷贝: 裁剪失败"); return; }
        try {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          addLog("success", "截屏已复制到剪贴板");
        } catch {
          addLog("warn", "截屏拷贝失败：浏览器不允写入图片剪贴板");
        }
      } catch (err) {
        addLog("error", "截屏拷贝失败: " + ((err && err.message) || "未知错误"));
        close();
      }
    });
    btnCancel.addEventListener("click", (e) => {
      e.stopPropagation();
      addLog("info", "截屏已取消");
      close();
    });

    onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    };
    document.addEventListener("keydown", onKey, true);

    onMove = (e) => {
      if (!dragging) return;
      updateSel(e.clientX, e.clientY);
    };
    onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      updateSel(e.clientX, e.clientY);
      if (rectInfo && rectInfo.width > 2 && rectInfo.height > 2) showActions();
    };

    overlay.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      // 只允许在画面上起拖；点在动作条/提示上不进入拖选
      if (e.target !== overlay) return;
      const r = shown();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      hint.style.color = "#dbe6f2";
      actions.style.display = "none";
      updateSel(e.clientX, e.clientY);
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
    });

    overlay.addEventListener("pointermove", (e) => drawMagnifier(e.clientX, e.clientY));
    overlay.addEventListener("pointerleave", () => { mag.style.display = "none"; });
    overlay.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      addLog("info", "截屏已取消（右键退出）");
      close();
    });
    overlay.addEventListener("dblclick", (e) => {
      if (e.target && e.target.closest && e.target.closest("button")) return;
      e.preventDefault();
      e.stopPropagation();
      addLog("info", "截屏已取消（双击退出）");
      close();
    });

    document.body.appendChild(overlay);
  };

  const openUsageModal = () => {
    const modal = document.getElementById("wt-usage-modal");
    const body = document.getElementById("wt-usage-text");
    if (body && !body.textContent) body.textContent = USAGE_TEXT;
    if (modal) modal.style.display = "flex";
  };

  const closeUsageModal = () => {
    const modal = document.getElementById("wt-usage-modal");
    if (modal) modal.style.display = "none";
  };

  // ---- Full-viewport image lightbox (web panel receive + send history) ----
  let imageLightbox = null;

  function onImageLightboxKeyDown(e) {
    if (!imageLightbox || e.isComposing) return;
    if (!document.hasFocus()) return;
    const overlay = imageLightbox.overlay;
    const active = document.activeElement;
    if (!active || !overlay.contains(active)) return;

    const key = e.key;
    if (key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeImageLightbox();
      return;
    }
    if (imageLightbox.mode !== "history") return;

    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey &&
        (e.code === "KeyC" || String(key).toLowerCase() === "c")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) copyHistoryEntry();
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;

    let handled = true;
    if (key === "Enter") {
      if (!e.repeat) resendHistoryEntry();
    } else if (key === "ArrowLeft" || key === "PageUp") {
      navigateSendHistory(-1);
    } else if (key === "ArrowRight" || key === "PageDown") {
      navigateSendHistory(1);
    } else if (key === "Home") {
      clearImageLightboxFeedback();
      sendHistoryIndex = 0;
      refreshHistory();
    } else if (key === "End") {
      clearImageLightboxFeedback();
      sendHistoryIndex = Math.max(0, state.historyEntries.length - 1);
      refreshHistory();
    } else {
      handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  function closeImageLightbox() {
    if (!imageLightbox) return;
    const current = imageLightbox;
    imageLightbox = null;
    window.removeEventListener("keydown", onImageLightboxKeyDown, true);
    current.overlay.remove();
    try {
      if (current.returnFocus && current.returnFocus.isConnected) {
        current.returnFocus.focus({ preventScroll: true });
      }
    } catch {}
  }

  function setImageLightboxFeedback(text, isError = false) {
    if (!imageLightbox || imageLightbox.mode !== "history") return;
    const feedback = imageLightbox.feedback;
    if (!feedback) return;
    feedback.textContent = text || "";
    feedback.classList.toggle("wt-image-lightbox-feedback-error", Boolean(text && isError));
  }

  function clearImageLightboxFeedback() {
    setImageLightboxFeedback("");
  }

  function syncImageLightbox() {
    if (!imageLightbox) return;
    const lightbox = imageLightbox;
    const img = lightbox.img;

    if (lightbox.mode === "history") {
      const entries = state.historyEntries || [];
      if (!entries.length) {
        closeImageLightbox();
        return;
      }
      if (sendHistoryIndex < 0) sendHistoryIndex = 0;
      if (sendHistoryIndex >= entries.length) sendHistoryIndex = entries.length - 1;
      const entry = entries[sendHistoryIndex];
      if (!entry) {
        closeImageLightbox();
        return;
      }
      if (entry.blobUrl) {
        if (img.getAttribute("src") !== entry.blobUrl) img.src = entry.blobUrl;
        img.alt = "发送历史图片预览";
      } else {
        img.removeAttribute("src");
      }
      lightbox.caption.textContent = `${entry.time} · ${entry.title} · ${entry.detail || ""}`;
      lightbox.error.style.display = entry.failed ? "" : "none";
      lightbox.error.textContent = entry.failed
        ? "这次发送失败：" + (entry.reason || "原因未记录") + "。可点击「发送」重试。"
        : "";
      const prev = lightbox.overlay.querySelector("#wt-send-history-prev");
      const next = lightbox.overlay.querySelector("#wt-send-history-next");
      const first = lightbox.overlay.querySelector("#wt-send-history-first");
      const last = lightbox.overlay.querySelector("#wt-send-history-last");
      const resend = lightbox.overlay.querySelector("#wt-send-history-resend");
      const copy = lightbox.overlay.querySelector("#wt-send-history-copy");
      if (first) first.disabled = sendHistoryIndex <= 0;
      if (prev) prev.disabled = sendHistoryIndex <= 0;
      if (next) next.disabled = sendHistoryIndex >= entries.length - 1;
      if (last) last.disabled = sendHistoryIndex >= entries.length - 1;
      if (resend) resend.disabled = historyResendBusy || !entry.blob;
      if (copy) copy.disabled = !entry.blob;
      return;
    }

    const info = state.imageInfo;
    if (!info || !info.blobUrl) {
      closeImageLightbox();
      return;
    }
    if (img.getAttribute("src") !== info.blobUrl) img.src = info.blobUrl;
    img.alt = info.name || "接收图片预览";
  }

  function openImageLightbox(mode) {
    const isHistory = mode === "history";
    if (isHistory) {
      const entry = state.historyEntries[sendHistoryIndex];
      if (!entry || !entry.blobUrl) return;
    } else if (!(state.imageInfo && state.imageInfo.blobUrl)) {
      return;
    }

    closeImageLightbox();
    const returnFocus = document.activeElement && typeof document.activeElement.focus === "function"
      ? document.activeElement
      : null;
    const overlay = document.createElement("div");
    overlay.id = "wt-image-lightbox";
    overlay.className = "wt-image-lightbox" + (isHistory ? " wt-image-lightbox-history" : " wt-image-lightbox-prep");
    overlay.tabIndex = -1;
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", isHistory ? "发送历史图片预览" : "接收图片预览");
    setSafeHTML(overlay, `
      <button id="wt-image-lightbox-close" class="wt-image-lightbox-close" type="button" title="关闭预览" aria-label="关闭预览">✕</button>
      <div class="wt-image-lightbox-stage">
        <div class="wt-image-lightbox-head">
          <div id="wt-image-lightbox-caption" class="wt-image-lightbox-caption"></div>
          <div id="wt-image-lightbox-error" class="wt-image-lightbox-error" style="display:none"></div>
        </div>
        <div class="wt-image-lightbox-media">
          <img id="wt-image-lightbox-img" class="wt-image-lightbox-img" draggable="false" alt="图片预览" />
        </div>
        <div id="wt-image-lightbox-actions" class="wt-image-lightbox-actions">
          <div class="wt-image-lightbox-nav" role="group" aria-label="发送历史导航">
            <button id="wt-send-history-first" class="wt-image-lightbox-icon-btn" type="button" title="首页" aria-label="首页">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M5 5v14" /><path d="M19 5 8 12l11 7V5z" /></svg>
            </button>
            <button id="wt-send-history-prev" class="wt-image-lightbox-icon-btn" type="button" title="上一页" aria-label="上一页">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M18 5 7 12l11 7V5z" /></svg>
            </button>
          </div>
          <div class="wt-image-lightbox-center-actions">
            <button id="wt-send-history-resend" class="wt-btn wt-btn-primary wt-image-lightbox-send" type="button">发送</button>
            <button id="wt-send-history-copy" class="wt-btn wt-image-lightbox-copy" type="button">复制</button>
          </div>
          <div class="wt-image-lightbox-nav" role="group" aria-label="发送历史导航">
            <button id="wt-send-history-next" class="wt-image-lightbox-icon-btn" type="button" title="下一页" aria-label="下一页">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M6 5l11 7L6 19V5z" /></svg>
            </button>
            <button id="wt-send-history-last" class="wt-image-lightbox-icon-btn" type="button" title="末页" aria-label="末页">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M6 5l11 7L6 19V5z" /><path d="M19 5v14" /></svg>
            </button>
          </div>
        </div>
        <div id="wt-image-lightbox-feedback" class="wt-image-lightbox-feedback" aria-live="polite"></div>
      </div>
    `);
    document.body.appendChild(overlay);

    const caption = overlay.querySelector("#wt-image-lightbox-caption");
    const error = overlay.querySelector("#wt-image-lightbox-error");
    const actions = overlay.querySelector("#wt-image-lightbox-actions");
    const feedback = overlay.querySelector("#wt-image-lightbox-feedback");
    if (!isHistory) {
      caption.style.display = "none";
      error.style.display = "none";
      actions.style.display = "none";
      feedback.style.display = "none";
    }

    imageLightbox = {
      mode: isHistory ? "history" : "prep",
      overlay,
      img: overlay.querySelector("#wt-image-lightbox-img"),
      caption,
      error,
      actions,
      feedback,
      returnFocus,
    };

    const bind = (selector, handler) => {
      const el = overlay.querySelector(selector);
      if (!el) return;
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        handler(e);
      });
    };
    bind("#wt-image-lightbox-close", () => closeImageLightbox());
    if (isHistory) {
      bind("#wt-send-history-first", () => {
        clearImageLightboxFeedback();
        sendHistoryIndex = 0;
        refreshHistory();
      });
      bind("#wt-send-history-prev", () => navigateSendHistory(-1));
      bind("#wt-send-history-next", () => navigateSendHistory(1));
      bind("#wt-send-history-last", () => {
        clearImageLightboxFeedback();
        sendHistoryIndex = Math.max(0, state.historyEntries.length - 1);
        refreshHistory();
      });
      bind("#wt-send-history-resend", () => resendHistoryEntry());
      bind("#wt-send-history-copy", () => copyHistoryEntry());
    }

    overlay.addEventListener("pointerdown", (e) => e.stopPropagation());
    overlay.addEventListener("click", (e) => {
      e.stopPropagation();
      const target = e.target;
      if (!target || !target.closest) return;
      if (target.closest("button, img, .wt-image-lightbox-caption, .wt-image-lightbox-error, .wt-image-lightbox-actions")) {
        if (!target.closest("button")) overlay.focus({ preventScroll: true });
        return;
      }
      closeImageLightbox();
    });

    syncImageLightbox();
    window.addEventListener("keydown", onImageLightboxKeyDown, true);
    try { overlay.focus({ preventScroll: true }); } catch {}
  }

  const bindEvents = () => {
    // Toggle collapse
    const togglePanelCollapsed = () => {
      state.panelCollapsed = !state.panelCollapsed;
      persistCollapsed(state.panelCollapsed);
      applyCollapsed();
    };
    toggleBtnEl.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePanelCollapsed();
    });
    headerEl.addEventListener("click", (e) => {
      if (e.detail < 2 || e.detail % 2 !== 0) return;
      const target = e.target;
      if (target && target.closest && target.closest("button")) return;
      e.preventDefault();
      try { window.getSelection()?.removeAllRanges(); } catch {}
      togglePanelCollapsed();
    }, true);

    // Dragging / resizing: Pointer Events + pointer capture.
    // 旧实现只用 document 的 mousemove/mouseup；鼠标移出窗口、跨过 iframe 或
    // 在窗口外松开时收不到 mouseup，dragState/resizeState 会残留，面板就继续跟随鼠标。
    let resizeState = null;
    let topResizeState = null;
    let widthResizeState = null;
    let leftResizeState = null;

    const endPanelDrag = (e) => {
      if (!dragState) return;
      if (e && e.pointerId !== undefined && e.pointerId !== dragState.pointerId) return;
      const pointerId = dragState.pointerId;
      const rect = panelRoot.getBoundingClientRect();
      persistPosition(rect.left, rect.top);
      dragState = null;
      try { if (headerEl.hasPointerCapture(pointerId)) headerEl.releasePointerCapture(pointerId); } catch {}
    };

    headerEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const target = e.target;
      if (target && target.closest && target.closest("button, input, select, textarea, a")) return;
      e.preventDefault();
      const rect = panelRoot.getBoundingClientRect();
      dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startLeft: rect.left,
        startTop: rect.top,
      };
      try { headerEl.setPointerCapture(e.pointerId); } catch {}
    });
    headerEl.addEventListener("pointermove", (e) => {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      const width = panelRoot.offsetWidth;
      const height = panelRoot.offsetHeight;
      const next = clampPosition(dragState.startLeft + dx, dragState.startTop + dy, width, height);
      panelRoot.style.left = next.left + "px";
      panelRoot.style.top = next.top + "px";
    });
    headerEl.addEventListener("pointerup", endPanelDrag);
    headerEl.addEventListener("pointercancel", endPanelDrag);
    headerEl.addEventListener("lostpointercapture", endPanelDrag);

    const endHeightResize = (e) => {
      if (!resizeState) return;
      if (e && e.pointerId !== undefined && e.pointerId !== resizeState.pointerId) return;
      const pointerId = resizeState.pointerId;
      resizeState = null;
      try {
        if (resizeHandleEl.hasPointerCapture(pointerId)) resizeHandleEl.releasePointerCapture(pointerId);
      } catch {}
    };

    resizeHandleEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      resizeState = {
        pointerId: e.pointerId,
        startY: e.clientY,
        startHeight: bodyEl.offsetHeight,
        startTop: panelRoot.getBoundingClientRect().top,
        chromeHeight: panelRoot.offsetHeight - bodyEl.offsetHeight,
      };
      try { resizeHandleEl.setPointerCapture(e.pointerId); } catch {}
    });
    resizeHandleEl.addEventListener("pointermove", (e) => {
      if (!resizeState || e.pointerId !== resizeState.pointerId) return;
      const dy = e.clientY - resizeState.startY;
      const maxByViewport = Math.max(160, window.innerHeight - resizeState.startTop - resizeState.chromeHeight);
      const newHeight = clampBodyHeight(Math.min(resizeState.startHeight + dy, maxByViewport));
      setPanelHeightFromDrag(newHeight);
    });
    resizeHandleEl.addEventListener("pointerup", endHeightResize);
    resizeHandleEl.addEventListener("pointercancel", endHeightResize);
    resizeHandleEl.addEventListener("lostpointercapture", endHeightResize);

    const endTopResize = (e) => {
      if (!topResizeState) return;
      if (e && e.pointerId !== undefined && e.pointerId !== topResizeState.pointerId) return;
      const pointerId = topResizeState.pointerId;
      const rect = panelRoot.getBoundingClientRect();
      persistPosition(rect.left, rect.top);
      topResizeState = null;
      try {
        if (topResizeHandleEl.hasPointerCapture(pointerId)) topResizeHandleEl.releasePointerCapture(pointerId);
      } catch {}
    };

    topResizeHandleEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      topResizeState = {
        pointerId: e.pointerId,
        startY: e.clientY,
        startBottom: panelRoot.getBoundingClientRect().bottom,
        startBodyHeight: bodyEl.offsetHeight,
        chromeHeight: panelRoot.offsetHeight - bodyEl.offsetHeight,
      };
      try { topResizeHandleEl.setPointerCapture(e.pointerId); } catch {}
    });
    topResizeHandleEl.addEventListener("pointermove", (e) => {
      if (!topResizeState || e.pointerId !== topResizeState.pointerId) return;
      const dy = e.clientY - topResizeState.startY;
      const maxForFixedBottom = Math.max(160, topResizeState.startBottom - topResizeState.chromeHeight);
      const newHeight = clampBodyHeight(Math.min(topResizeState.startBodyHeight - dy, maxForFixedBottom));
      setPanelHeightFromDrag(newHeight);
      const newTop = topResizeState.startBottom - panelRoot.offsetHeight;
      panelRoot.style.top = Math.max(0, Math.round(newTop)) + "px";
    });
    topResizeHandleEl.addEventListener("pointerup", endTopResize);
    topResizeHandleEl.addEventListener("pointercancel", endTopResize);
    topResizeHandleEl.addEventListener("lostpointercapture", endTopResize);

    const endWidthResize = (e) => {
      if (!widthResizeState) return;
      if (e && e.pointerId !== undefined && e.pointerId !== widthResizeState.pointerId) return;
      const pointerId = widthResizeState.pointerId;
      persistPanelWidth(state.panelWidth);
      const rect = panelRoot.getBoundingClientRect();
      persistPosition(rect.left, rect.top);
      widthResizeState = null;
      try {
        if (widthResizeHandleEl.hasPointerCapture(pointerId)) widthResizeHandleEl.releasePointerCapture(pointerId);
      } catch {}
    };

    widthResizeHandleEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      widthResizeState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startWidth: state.panelWidth,
      };
      try { widthResizeHandleEl.setPointerCapture(e.pointerId); } catch {}
    });
    widthResizeHandleEl.addEventListener("pointermove", (e) => {
      if (!widthResizeState || e.pointerId !== widthResizeState.pointerId) return;
      const nextWidth = clampPanelWidth(widthResizeState.startWidth + (e.clientX - widthResizeState.startX));
      if (nextWidth === state.panelWidth) return;
      state.panelWidth = nextWidth;
      panelRoot.style.width = nextWidth + "px";
      const rect = panelRoot.getBoundingClientRect();
      const clamped = clampPosition(rect.left, rect.top, nextWidth, panelRoot.offsetHeight);
      panelRoot.style.left = clamped.left + "px";
      panelRoot.style.top = clamped.top + "px";
    });
    widthResizeHandleEl.addEventListener("pointerup", endWidthResize);
    widthResizeHandleEl.addEventListener("pointercancel", endWidthResize);
    widthResizeHandleEl.addEventListener("lostpointercapture", endWidthResize);

    const endLeftResize = (e) => {
      if (!leftResizeState) return;
      if (e && e.pointerId !== undefined && e.pointerId !== leftResizeState.pointerId) return;
      const pointerId = leftResizeState.pointerId;
      persistPanelWidth(state.panelWidth);
      const rect = panelRoot.getBoundingClientRect();
      persistPosition(rect.left, rect.top);
      leftResizeState = null;
      try {
        if (leftResizeHandleEl.hasPointerCapture(pointerId)) leftResizeHandleEl.releasePointerCapture(pointerId);
      } catch {}
    };

    leftResizeHandleEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = panelRoot.getBoundingClientRect();
      leftResizeState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startWidth: state.panelWidth,
        startRight: rect.right,
        borderWidth: panelRoot.offsetWidth - state.panelWidth,
      };
      try { leftResizeHandleEl.setPointerCapture(e.pointerId); } catch {}
    });
    leftResizeHandleEl.addEventListener("pointermove", (e) => {
      if (!leftResizeState || e.pointerId !== leftResizeState.pointerId) return;
      const dx = e.clientX - leftResizeState.startX;
      let nextWidth = clampPanelWidth(leftResizeState.startWidth - dx);
      const maxForFixedRight = Math.max(260, Math.floor(leftResizeState.startRight - leftResizeState.borderWidth));
      if (nextWidth > maxForFixedRight) nextWidth = Math.max(260, maxForFixedRight);
      if (nextWidth === state.panelWidth) return;
      state.panelWidth = nextWidth;
      panelRoot.style.width = nextWidth + "px";
      panelRoot.style.left = Math.max(0, Math.round(leftResizeState.startRight - panelRoot.offsetWidth)) + "px";
    });
    leftResizeHandleEl.addEventListener("pointerup", endLeftResize);
    leftResizeHandleEl.addEventListener("pointercancel", endLeftResize);
    leftResizeHandleEl.addEventListener("lostpointercapture", endLeftResize);

    // 指针在浏览器窗口外松开、切到其他窗口等情况下也要收尾。
    window.addEventListener("blur", () => {
      endPanelDrag();
      endHeightResize();
      endTopResize();
      endWidthResize();
      endLeftResize();
    });

    // 内容高度由 CSS 自动适配时，面板变高/变矮后会由该观察器重新夹回视口。
    if (typeof ResizeObserver === "function") {
      const panelResizeObserver = new ResizeObserver(() => {
        if (!panelRoot || !panelRoot.isConnected || !panelRoot.offsetWidth || !panelRoot.offsetHeight) return;
        if (state.panelCollapsed) return;
        if (dragState || resizeState || topResizeState || widthResizeState || leftResizeState) return;
        applyPosition();
      });
      panelResizeObserver.observe(panelRoot);
    }

    // Button press feedback (delegated)
    bodyEl.addEventListener("pointerdown", (e) => {
      const target = e.target;
      if (!target || !target.closest) return;
      const btn = target.closest(".wt-btn, .wt-eye");
      if (!btn || btn.disabled) return;
      btn.classList.remove("wt-btn-pressed");
      void btn.offsetWidth;
      btn.classList.add("wt-btn-pressed");
      setTimeout(() => btn.classList.remove("wt-btn-pressed"), 220);
    }, true);

    // Body action buttons (delegated)
    bodyEl.addEventListener("click", (e) => {
      const target = e.target;

      // Copy logs
      if (target.id === "wt-log-copy") {
        const text = state.logs.map((l) => `[${l.time}] ${l.message}`).join("\n");
        copyToClipboard(text).then(() => {
          addLog("success", "日志已复制到剪贴板");
          refreshLogContainer();
        });
        return;
      }

      // Clear logs
      if (target.id === "wt-log-clear") {
        if (target.dataset.confirming === "true") {
          state.logs = [];
          target.dataset.confirming = "false";
          target.textContent = "清空";
          target.classList.remove("wt-btn-danger");
          addLog("info", "日志已清空");
          refreshLogContainer();
        } else {
          target.dataset.confirming = "true";
          target.textContent = "确认清空？";
          target.classList.add("wt-btn-danger");
          setTimeout(() => {
            if (target.dataset.confirming === "true") {
              target.dataset.confirming = "false";
              target.textContent = "清空";
              target.classList.remove("wt-btn-danger");
            }
          }, 3000);
        }
        return;
      }

      // Paste image from clipboard and send to PS
      if (target.id === "wt-paste-and-send") {
        pasteAndSend();
        return;
      }
    });

    // Connection settings: save / test / paste-all / eye toggle
    const btnBridgeSave = bodyEl.querySelector("#wt-bridge-save");
    if (btnBridgeSave) {
      btnBridgeSave.addEventListener("click", () => {
        saveBridgeConfig();
      });
    }

    const btnBridgeTest = bodyEl.querySelector("#wt-bridge-test");
    if (btnBridgeTest) {
      btnBridgeTest.addEventListener("click", () => {
        testBridgeConfig();
      });
    }

    const btnConnPasteAll = bodyEl.querySelector("#wt-conn-paste-all");
    if (btnConnPasteAll) {
      btnConnPasteAll.addEventListener("click", () => {
        pasteConnectionString();
      });
    }

    const btnCacheOpen = bodyEl.querySelector("#wt-cache-open");
    if (btnCacheOpen) btnCacheOpen.addEventListener("click", copyPluginCachePath);
    const btnCacheClear = bodyEl.querySelector("#wt-cache-clear");
    if (btnCacheClear) btnCacheClear.addEventListener("click", clearPluginCache);

    const bridgeTokenInput = bodyEl.querySelector("#wt-bridge-token");
    const btnConnEye = bodyEl.querySelector("#wt-conn-eye");
    if (btnConnEye && bridgeTokenInput) {
      btnConnEye.addEventListener("click", () => {
        const visible = bridgeTokenInput.type === "password";
        bridgeTokenInput.type = visible ? "text" : "password";
        btnConnEye.dataset.visible = visible ? "true" : "false";
        btnConnEye.title = visible ? "隐藏令牌" : "显示令牌";
      });
    }

    // Toggle: quick paste
    const toggleQuickPaste = bodyEl.querySelector("#wt-toggle-quick-paste input");
    if (toggleQuickPaste) {
      toggleQuickPaste.addEventListener("change", (e) => {
        updateQuickPasteState(e.target.checked);
      });
    }
    const toggleQuickPasteSetting = bodyEl.querySelector("#wt-toggle-quick-paste-setting input");
    if (toggleQuickPasteSetting) {
      toggleQuickPasteSetting.addEventListener("change", (e) => {
        updateQuickPasteState(e.target.checked);
      });
    }

    const restoreDefaultsBtn = bodyEl.querySelector("#wt-restore-defaults");
    if (restoreDefaultsBtn) restoreDefaultsBtn.addEventListener("click", restoreDefaultSettings);

    const toggleManualSend = bodyEl.querySelector("#wt-toggle-manual-send input");
    if (toggleManualSend) {
      toggleManualSend.addEventListener("change", (e) => {
        setManualSendEnabled(e.target.checked);
      });
    }
    const togglePasteSend = bodyEl.querySelector("#wt-toggle-paste-send input");
    if (togglePasteSend) {
      togglePasteSend.addEventListener("change", (e) => {
        setPasteSendEnabled(e.target.checked);
      });
    }
    const toggleScreenshotSend = bodyEl.querySelector("#wt-toggle-screenshot-send input");
    if (toggleScreenshotSend) {
      toggleScreenshotSend.addEventListener("change", (e) => {
        setScreenshotSendEnabled(e.target.checked);
      });
    }
    const screenshotBtn = bodyEl.querySelector("#wt-screenshot-start");
    if (screenshotBtn) {
      screenshotBtn.addEventListener("click", startScreenshotFlow);
    }
    const usageOpenBtn = bodyEl.querySelector("#wt-usage-open");
    if (usageOpenBtn) usageOpenBtn.addEventListener("click", openUsageModal);
    const usageCloseBtn = bodyEl.querySelector("#wt-usage-close");
    if (usageCloseBtn) usageCloseBtn.addEventListener("click", closeUsageModal);
    const usageModal = bodyEl.querySelector("#wt-usage-modal");
    if (usageModal) {
      usageModal.addEventListener("click", (e) => {
        if (e.target === usageModal) closeUsageModal();
      });
    }
    const linkLocal = bodyEl.querySelector("#wt-link-local");
    if (linkLocal) {
      linkLocal.addEventListener("click", () => {
        if (isLanMode()) setLanEnabled(false);
      });
    }
    const linkLan = bodyEl.querySelector("#wt-link-lan");
    if (linkLan) {
      linkLan.addEventListener("click", () => {
        if (!isLanMode()) setLanEnabled(true);
      });
    }
    const toggleLog = bodyEl.querySelector("#wt-toggle-log input");
    if (toggleLog) {
      toggleLog.addEventListener("change", (e) => {
        setLogEnabled(e.target.checked);
      });
    }

    const statusJump = bodyEl.querySelector("#wt-status-jump");
    if (statusJump) statusJump.addEventListener("click", jumpToSettings);

    // Button: inject to clipboard
    const btnInject = bodyEl.querySelector("#wt-prep-inject");
    if (btnInject) {
      btnInject.addEventListener("click", () => {
        writePrepToClipboard();
      });
    }

    // Drag image out to webpage upload area（拖拽图片到网页输入区）
    const dragEl = bodyEl.querySelector("#wt-prep-img");
    if (dragEl) {
      dragEl.addEventListener("dragstart", (e) => {
        if (!state.imageInfo || !state.imageInfo.blob) {
          e.preventDefault();
          return;
        }
        const blob = state.imageInfo.blob;
        const fileName = state.imageInfo.name || "image.png";
        const mimeType = blob.type || "image/png";
        try {
          // 用页面主世界的 File 构造器，避免跨隔离世界被重打包（丢名/读不到）
          const PageFile = (typeof unsafeWindow !== "undefined" && unsafeWindow.File) || File;
          const file = new PageFile([blob], fileName, { type: mimeType });
          e.dataTransfer.clearData();
          // 附带可抓取的 data URL（text/uri-list），Gemini 等站可 fetch，绕过 blob URL 跨文档失效
          if (state.imageInfo && state.imageInfo.dataUrl) {
            e.dataTransfer.setData("text/uri-list", state.imageInfo.dataUrl);
          }
          e.dataTransfer.effectAllowed = "copy";
          e.dataTransfer.items.add(file);
          e.dataTransfer.clearData("text/plain");
        } catch (err) {
          // 静默降级（仍保留原生 img 拖拽）
        }
        addLog("info", "已开始拖拽图片到网页: " + fileName + " (" + formatSize(blob.size || 0) + ")");
      });
      dragEl.addEventListener("click", () => openImageLightbox("prep"));
    }

    const historyImg = bodyEl.querySelector("#wt-send-history-img");
    if (historyImg) {
      historyImg.addEventListener("click", () => openImageLightbox("history"));
    }

    // Toggle: download intercept
    const toggleIntercept = bodyEl.querySelector("#wt-toggle-intercept input");
    if (toggleIntercept) {
      toggleIntercept.addEventListener("change", (e) => {
        updateDownloadInterceptState(e.target.checked);
        addLog("info", "下载拦截：" + (e.target.checked ? "开启" : "关闭"));
      });
    }

    // Toggle: context menu intercept
    const toggleContextMenu = bodyEl.querySelector("#wt-toggle-context-menu input");
    if (toggleContextMenu) {
      toggleContextMenu.addEventListener("change", (e) => {
        updateContextMenuInterceptState(e.target.checked);
        addLog("info", "右键拦截：" + (e.target.checked ? "开启" : "关闭"));
      });
    }

    // Drop zone: 拖拽返回图片（网页图片 / 本地文件 → PS）
    const dropZone = bodyEl.querySelector("#wt-drop-zone");
    if (dropZone) {
      dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (dropFlashTimer) return; // flash 反馈期间不进入 hover
        dropZone.classList.add("wt-drop-zone-hover");
        const textEl = document.getElementById("wt-drop-zone-text");
        if (textEl) textEl.textContent = "松开即可发送到 PS";
      });
      dropZone.addEventListener("dragleave", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.remove("wt-drop-zone-hover");
        if (dropFlashTimer) return;
        const textEl = document.getElementById("wt-drop-zone-text");
        if (textEl) textEl.textContent = "拖拽到此处发送到 PS";
      });
      dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.remove("wt-drop-zone-hover");
        handleDropToSend(e.dataTransfer);
      });
    }

    // Document-level drop capture: some sites keep their own drag layer above
    // the panel, so the drop target is the page, not the panel. If the pointer
    // is geometrically inside the panel, handle it here.
    const pointInPanel = (x, y) => {
      if (!panelRoot) return false;
      const r = panelRoot.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    let dragDebugLogged = false;
    document.addEventListener("dragover", (e) => {
      if (!state.manualSendEnabled || !pointInPanel(e.clientX, e.clientY)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      if (!dragDebugLogged) {
        dragDebugLogged = true;
        addLog("info", "拖拽事件已到达面板，正在读取图片数据...");
      }
    }, true);
    document.addEventListener("drop", (e) => {
      if (!state.manualSendEnabled || !pointInPanel(e.clientX, e.clientY)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDebugLogged = false;
      lastNativeDropAt = Date.now();
      handleDropToSend(e.dataTransfer);
    }, true);

    // Some sites (e.g. 即梦 thumbnails) use pointer-driven drag rather than
    // native HTML5 DnD. Keep a pointer fallback for those pages.
    let pointerDrag = null;
    let lastNativeDropAt = 0;
    document.addEventListener("pointerdown", (e) => {
      if (!state.manualSendEnabled || !state.bridgeConnected) return;
      const target = e.target;
      if (panelRoot && target && (panelRoot.contains(target) ||
          (target.closest && target.closest("#wt-image-lightbox")))) {
        // 在面板里按下（例如点「复制日志」）时清掉残留拖拽，避免把上一次的图再发一遍
        pointerDrag = null;
        return;
      }
      const path = e.composedPath ? e.composedPath() : [];
      const img = (target && target.closest ? target.closest("img") : null)
        || path.find((node) => node && node.tagName === "IMG");
      if (!img || !img.src) return;
      pointerDrag = { src: img.src, x: e.clientX, y: e.clientY, moved: false, at: Date.now() };
    }, true);
    // 原生拖拽会触发 pointercancel 而不是 pointerup；不清理就会留下"幽灵拖拽"，
    // 下一次在面板里松手时把旧图再发一次（用户反馈的"点复制日志又发了一张"）。
    document.addEventListener("pointercancel", () => {
      pointerDrag = null;
    }, true);
    document.addEventListener("pointermove", (e) => {
      if (!pointerDrag) return;
      if (Math.hypot(e.clientX - pointerDrag.x, e.clientY - pointerDrag.y) > 12) {
        pointerDrag.moved = true;
      }
    }, true);
    document.addEventListener("pointerup", (e) => {
      const drag = pointerDrag;
      pointerDrag = null;
      if (!drag || !drag.moved || Date.now() - lastNativeDropAt < 800) return;
      if (Date.now() - (drag.at || 0) > 10000) return; // 过期拖拽不再发送
      if (!pointInPanel(e.clientX, e.clientY) || !state.manualSendEnabled || !state.bridgeConnected) return;
      addLog("info", "pointer 拖拽已到达面板，正在读取图片...");
      if (drag.src.startsWith("blob:")) {
        captureAndSendDownloadFromBlobUrl(drag.src, inferDropFileName(drag.src, null), "pointer 拖拽");
      } else {
        captureAndSendDownloadFromUrl(drag.src, inferDropFileName(drag.src, null), "pointer 拖拽");
      }
    }, true);

    window.addEventListener("resize", () => {
      if (!panelRoot) return;
      const nextWidth = clampPanelWidth(state.panelWidth);
      if (nextWidth !== state.panelWidth) {
        persistPanelWidth(nextWidth);
        panelRoot.style.width = nextWidth + "px";
      }
      if (state.panelHeightManual) {
        const nextHeight = clampBodyHeight(state.panelBodyHeight);
        if (nextHeight !== state.panelBodyHeight) {
          state.panelBodyHeight = nextHeight;
          if (bodyEl) bodyEl.style.height = nextHeight + "px";
        }
      } else if (bodyEl) {
        bodyEl.style.height = "auto";
      }
      applyPosition();
    });
  };

  const copyToClipboard = async (text) => {
    const str = String(text || "");
    if (!str) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch { /* fall through */ }
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand("copy");
      return true;
    } catch {
      return false;
    } finally {
      document.body.removeChild(ta);
    }
  };

  // ---- Styles ----
  const PANEL_STYLE = `
    #wt-panel-root {
      position: fixed;
      z-index: 2147483646;
      width: 300px;
      min-width: 260px;
      max-height: calc(100vh - 16px);
      display: flex;
      flex-direction: column;
      background: #1a1d23;
      border: 1px solid #2a3040;
      border-radius: 8px;
      box-shadow: 0 4px 24px rgba(0,0,0,0.5);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 12px;
      color: #c0ccd8;
      user-select: none;
      overflow: hidden;
      transition: box-shadow 0.2s;
    }
    #wt-panel-root:hover {
      box-shadow: 0 6px 32px rgba(0,0,0,0.6);
    }

    /* Header */
    #wt-panel-header {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 0 0 auto;
      padding: 8px 10px;
      background: #252b36;
      border-bottom: 1px solid #2a3040;
      cursor: move;
    }
    #wt-panel-header,
    #wt-panel-resize,
    #wt-panel-resize-x,
    #wt-panel-resize-left,
    #wt-panel-resize-top {
      touch-action: none;
    }
    #wt-panel-title {
      font-weight: 600;
      font-size: 13px;
      color: #d4dde9;
      white-space: nowrap;
    }
    #wt-panel-connection {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-left: auto;
      font-size: 11px;
      color: #8899aa;
    }
    #wt-panel-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    #wt-panel-toggle {
      background: #3a4452;
      border: 1px solid #4a5a6f;
      border-radius: 4px;
      color: #d4dde9;
      cursor: pointer;
      font-size: 12px;
      padding: 3px 8px;
      line-height: 1;
      flex-shrink: 0;
      white-space: nowrap;
    }
    #wt-panel-toggle:hover {
      background: #4a5a6f;
      color: #fff;
    }

    /* Body */
    #wt-panel-body {
      overflow-y: auto;
      overflow-x: hidden;
      display: flex;
      flex-direction: column;
      gap: 0;
      min-height: 0;
      max-height: calc(100vh - 70px);
      scrollbar-width: thin;
      scrollbar-color: #3a4452 #1a1d23;
    }
    #wt-panel-body::-webkit-scrollbar {
      width: 6px;
    }
    #wt-panel-body::-webkit-scrollbar-track {
      background: #1a1d23;
    }
    #wt-panel-body::-webkit-scrollbar-thumb {
      background: #3a4452;
      border-radius: 3px;
    }

    /* Resize handle */
    #wt-panel-resize {
      height: 5px;
      cursor: ns-resize;
      background: transparent;
      border-top: 1px solid #2a3040;
      transition: background 0.15s;
    }
    #wt-panel-resize:hover {
      background: #2a3a4a;
    }
    #wt-panel-resize-x {
      position: absolute;
      top: 38px;
      right: 0;
      bottom: 6px;
      z-index: 5;
      width: 5px;
      cursor: ew-resize;
      background: rgba(255, 255, 255, 0.04);
      border-radius: 3px 0 0 3px;
      transition: background 0.15s;
    }
    #wt-panel-resize-x:hover {
      background: rgba(64, 192, 255, 0.28);
    }
    #wt-panel-resize-left {
      position: absolute;
      top: 38px;
      left: 0;
      bottom: 6px;
      z-index: 5;
      width: 5px;
      cursor: ew-resize;
      background: rgba(255, 255, 255, 0.04);
      border-radius: 0 3px 3px 0;
      transition: background 0.15s;
    }
    #wt-panel-resize-left:hover {
      background: rgba(64, 192, 255, 0.28);
    }
    #wt-panel-resize-top {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      z-index: 6;
      height: 5px;
      cursor: ns-resize;
      background: transparent;
      transition: background 0.15s;
    }
    #wt-panel-resize-top:hover {
      background: rgba(64, 192, 255, 0.28);
    }

    /* Collapsed */
    #wt-panel-root.wt-collapsed #wt-panel-body,
    #wt-panel-root.wt-collapsed #wt-panel-resize,
    #wt-panel-root.wt-collapsed #wt-panel-resize-x,
    #wt-panel-root.wt-collapsed #wt-panel-resize-left,
    #wt-panel-root.wt-collapsed #wt-panel-resize-top {
      display: none;
    }

    /* Section */
    .wt-section {
      flex: 0 0 auto;
      margin: 8px;
      border: 1px solid #2a3040;
      border-radius: 6px;
      background: #1f252e;
      overflow: hidden;
    }
    .wt-section-header {
      display: flex;
      align-items: center;
      gap: 6px;
      background: #252b36;
      padding: 6px 10px;
      font-size: 11px;
      font-weight: 600;
      color: #a0b0c0;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      border-bottom: 1px solid #2a3040;
      user-select: none;
    }
    .wt-section-title-text { flex: none; }
    .wt-section-summary {
      margin-left: auto;
      min-width: 0;
      max-width: 72%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0;
      text-transform: none;
      color: #9aa3ad;
    }
    .wt-section-summary.wt-tone-ok { color: #86efac; }
    .wt-section-summary.wt-tone-wait { color: #fcd34d; }
    .wt-section-summary.wt-tone-err { color: #fca5a5; }
    .wt-section:not(.wt-collapsed) .wt-section-summary { display: none; }
    .wt-section-body {
      padding: 8px 10px;
    }
    .wt-section-chevron {
      background: none;
      border: none;
      color: #8899aa;
      cursor: pointer;
      font-size: 10px;
      line-height: 1;
      padding: 0 5px 0 0;
      flex: none;
    }
    .wt-section-chevron:hover { color: #d6e2ee; }
    .wt-section.wt-collapsed > :not(.wt-section-header) { display: none !important; }
    .wt-section-log {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      min-height: 0;
    }
    .wt-subsection-title {
      font-size: 11px;
      font-weight: 600;
      color: #8899aa;
      margin: 2px 0 6px;
    }
    .wt-settings-group {
      border-top: 1px solid #2a3040;
      padding: 7px 0;
    }
    .wt-settings-group:first-child {
      border-top: none;
      padding-top: 0;
    }
    .wt-settings-label {
      font-size: 11px;
      font-weight: 600;
      color: #a0b0c0;
      margin-bottom: 4px;
    }
    .wt-default-layout-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .wt-default-layout-row .wt-settings-label { margin-bottom: 0; }
    .wt-lan-settings {
      border-top: 1px solid #2a3040;
      padding-top: 8px;
      margin-top: 2px;
    }
    .wt-status-lan-block {
      margin-top: 7px;
      padding-top: 7px;
      border-top: 1px solid #2a3040;
    }
    .wt-status-lan-block .wt-lan-settings {
      margin-top: 0;
      padding-top: 0;
      border-top: none;
    }
    .wt-status-lan-block .wt-conn-heading { margin-top: 0; }
    .wt-status-lan-block .wt-field-row { align-items: center; }
    .wt-status-lan-block .wt-field-label { min-width: 36px; }
    .wt-status-lan-block .wt-button-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
    }
    .wt-status-lan-block .wt-button-row.wt-row-right { justify-content: flex-end; }
    .wt-status-lan-block .wt-button-row .wt-hint-text {
      flex: 1 1 64px;
      min-width: 0;
      margin-top: 0;
      overflow-wrap: anywhere;
    }
    .wt-status-lan-block .wt-btn { max-width: 100%; }
    .wt-status-lan-block .wt-conn-body { padding: 5px 6px 6px; }
    .wt-status-lan-block .wt-input { width: 100%; }
    .wt-conn-heading {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin: 6px 0;
      font-size: 11px;
      font-weight: 600;
      color: #a0b0c0;
    }
    .wt-overlap-warning {
      margin-top: 6px;
      padding: 6px 8px;
      border-left: 2px solid #e05a5a;
      background: #2a1c1c;
      color: #f08080;
      font-size: 11px;
      line-height: 1.45;
    }
    #wt-cache-path {
      word-break: break-all;
      user-select: text;
    }
    .wt-send-history-preview {
      height: 150px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #161920;
      border: 1px solid #2a3040;
      border-radius: 4px;
      margin-bottom: 6px;
      overflow: hidden;
    }
    .wt-send-history-img {
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      cursor: zoom-in;
    }
    .wt-send-history-empty {
      padding: 16px 8px;
      text-align: center;
      color: #5a6675;
      border: 1px dashed #333a46;
      border-radius: 4px;
    }
    /* Status row */
    .wt-status-row {
      display: flex;
      gap: 4px;
      padding: 2px 0;
    }
    .wt-status-label {
      color: #8899aa;
      flex-shrink: 0;
    }
    .wt-status-value {
      color: #c0ccd8;
    }

    /* 状态区常驻版本号 */
    .wt-version {
      margin-bottom: 6px;
      color: #7f8a97;
      font-size: 10.5px;
      letter-spacing: 0.3px;
    }

    /* 截屏面板的红色提示（双类名提高优先级，压过 .wt-hint-text 的灰色） */
    .wt-hint-text.wt-shot-esc {
      color: #fca5a5;
      margin-top: 2px;
    }
    .wt-hint-text.wt-shot-status {
      margin-top: 4px;
      white-space: normal;
    }
    .wt-port-conflict {
      margin-top: 6px;
      padding: 6px 8px;
      border: 1px solid #7f2d2d;
      border-radius: 6px;
      background: #3a1c1c;
      color: #fca5a5;
      font-size: 11.5px;
      line-height: 1.5;
    }

    /* 使用声明弹窗 */
    .wt-modal {
      position: fixed;
      inset: 0;
      z-index: 2147483000;
      background: rgba(0, 0, 0, 0.55);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .wt-modal-card {
      width: min(560px, 100%);
      max-height: 82vh;
      display: flex;
      flex-direction: column;
      gap: 8px;
      background: #1c2026;
      border: 1px solid #2c3440;
      border-radius: 10px;
      padding: 14px;
      box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
    }
    .wt-modal-title {
      font-size: 13px;
      font-weight: 700;
      color: #e6edf5;
    }
    .wt-modal-body {
      flex: 1;
      min-height: 0;
      overflow: auto;
      white-space: pre-wrap;
      font-size: 11.5px;
      line-height: 1.6;
      color: #c3cedb;
      background: #15181d;
      border: 1px solid #2a323d;
      border-radius: 6px;
      padding: 10px;
    }
    .wt-consent-line {
      display: flex;
      gap: 8px;
      align-items: flex-start;
      font-size: 11.5px;
      line-height: 1.5;
      color: #cfd9e4;
    }
    .wt-consent-line.is-locked { color: #7f8a97; }
    .wt-inline-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    /* 状态区：一句结论 + 三行事实 */
    .wt-conclusion {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 0 0 8px;
      padding: 7px 10px;
      border: 1px solid transparent;
      border-radius: 7px;
      font-size: 12.5px;
      font-weight: 700;
      line-height: 1.4;
    }
    .wt-conclusion.wt-tone-ok { color: #b9f5cf; background: #14301f; border-color: #2c6b45; }
    .wt-conclusion.wt-tone-wait { color: #fde9ae; background: #33290f; border-color: #6d571c; }
    .wt-conclusion.wt-tone-err { color: #fbc6c6; background: #3a1a1a; border-color: #7a2f2f; }
    .wt-conclusion.wt-tone-muted { color: #cbd2da; background: #24282e; border-color: #3a4048; }
    .wt-fact {
      display: grid;
      grid-template-columns: 76px 1fr;
      gap: 8px;
      padding: 4px 0;
      border-top: 1px dashed rgba(255, 255, 255, 0.1);
      font-size: 12px;
    }
    .wt-fact-key { color: #8fa0b2; }
    .wt-fact-value { color: #dfe4ea; overflow-wrap: break-word; }
    .wt-fact-value.wt-tone-ok { color: #86efac; }
    .wt-fact-value.wt-tone-wait { color: #fcd34d; }
    .wt-fact-value.wt-tone-err { color: #fca5a5; }
    .wt-fact-value.wt-tone-muted { color: #9aa3ad; }
    .wt-link-switch {
      display: flex;
      gap: 4px;
      min-width: 0;
    }
    .wt-link-btn {
      flex: 1 1 0;
      min-width: 0;
      padding: 2px 6px;
      border: 1px solid #3a4452;
      border-radius: 4px;
      background: #28303a;
      color: #aebdcd;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      transition: background-color 0.15s, border-color 0.15s, color 0.15s;
    }
    .wt-link-btn:hover { background: #313c49; border-color: #4a5a6f; }
    .wt-link-btn.wt-link-active {
      background: #1a5a8a;
      border-color: #2a7aba;
      color: #e7f6ff;
      font-weight: 600;
    }
    .wt-status-hint {
      display: flex;
      gap: 8px;
      align-items: center;
      margin-top: 8px;
      padding: 7px 9px;
      border: 1px solid #6d571c;
      border-radius: 7px;
      background: #33290f;
      color: #fde9ae;
      font-size: 11.5px;
      line-height: 1.5;
    }
    .wt-status-hint .wt-btn-sm { flex: none; }

    /* Field row */
    .wt-field-row {
      display: flex;
      align-items: flex-start;
      gap: 4px;
      padding: 2px 0;
    }
    .wt-field-label {
      color: #8899aa;
      flex-shrink: 0;
      min-width: 48px;
    }
    .wt-field-value {
      color: #c0ccd8;
      word-break: break-all;
      line-height: 1.4;
    }
    .wt-conn-details {
      border: 1px solid #2a3040;
      border-radius: 4px;
      margin: 4px 0 6px;
      background: rgba(255, 255, 255, 0.015);
    }
    .wt-conn-details summary {
      cursor: pointer;
      padding: 4px 6px;
      font-size: 11px;
      color: #a8b8c8;
      user-select: none;
    }
    .wt-conn-body {
      padding: 4px 6px 6px;
      border-top: 1px solid #2a3040;
    }
    .wt-token-wrap {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: 1;
      min-width: 0;
    }
    .wt-eye {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 22px;
      padding: 0;
      background: #28303a;
      border: 1px solid #3a4452;
      border-radius: 3px;
      color: #c0ccd8;
      cursor: pointer;
    }
    .wt-eye:hover {
      background: #313c49;
      border-color: #4a5a6f;
    }
    .wt-eye .wt-eye-slash {
      display: block;
    }
    .wt-eye[data-visible="true"] .wt-eye-slash {
      display: none;
    }
    .wt-conn-error {
      margin-top: 4px;
      font-size: 11px;
      line-height: 1.5;
      color: #e05a5a;
      word-break: break-word;
    }
    .wt-input {
      flex: 1;
      min-width: 0;
      box-sizing: border-box;
      background: #161920;
      color: #c0ccd8;
      border: 1px solid #3a4452;
      border-radius: 3px;
      padding: 3px 6px;
      font-size: 11px;
      font-family: inherit;
      outline: none;
    }
    .wt-input:focus {
      border-color: #1a6aaa;
    }
    .wt-dim {
      color: #556677 !important;
      font-style: italic;
    }

    /* Image preview */
    .wt-prep-warning {
      color: #e04040;
      font-size: 11px;
      margin-top: 2px;
      line-height: 1.4;
    }
    .wt-clipboard-status {
      font-size: 11px;
      line-height: 1.4;
      margin-top: 2px;
    }
    .wt-clipboard-ok {
      color: #40c040;
    }
    .wt-clipboard-fail {
      color: #e04040;
    }
    .wt-image-preview-area {
      margin: 4px 0;
      position: relative;
      display: inline-block;
      text-align: center;
    }
    .wt-image-preview {
      display: block;
      margin-left: auto;
      margin-right: auto;
      max-width: 100%;
      max-height: 120px;
      border: 1px solid #3a4558;
      border-radius: 4px;
      cursor: zoom-in;
    }
    .wt-image-preview:active {
      cursor: zoom-in;
    }
    .wt-image-hint {
      display: block;
      margin-top: 2px;
      font-size: 10px;
      color: #556677;
    }

    /* Hint text */
    .wt-hint-text {
      color: #556677;
      font-size: 10px;
      font-style: italic;
      margin-top: 4px;
    }

    /* Intercept status */
    .wt-intercept-status {
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 3px;
      flex-shrink: 0;
      line-height: 1.6;
    }
    .wt-intercept-active {
      color: #40c040;
      background: rgba(64, 192, 64, 0.12);
      border: 1px solid rgba(64, 192, 64, 0.3);
    }
    .wt-intercept-off {
      color: #556677;
      background: rgba(85, 102, 119, 0.12);
      border: 1px solid transparent;
    }
    .wt-intercept-no-bridge {
      color: #c0a040;
      background: rgba(192, 160, 64, 0.12);
      border: 1px solid rgba(192, 160, 64, 0.3);
    }

    /* Log container */
    .wt-log-container {
      overflow-y: auto;
      padding: 4px 8px;
      background: #161920;
      font-family: "Courier New", Consolas, monospace;
      font-size: 10px;
      min-height: 40px;
      max-height: 140px;
      scrollbar-width: thin;
      scrollbar-color: #3a4452 #161920;
    }
    .wt-log-container::-webkit-scrollbar {
      width: 5px;
    }
    .wt-log-container::-webkit-scrollbar-track {
      background: #161920;
    }
    .wt-log-container::-webkit-scrollbar-thumb {
      background: #3a4452;
      border-radius: 3px;
    }
    .wt-log-entry {
      padding: 1px 0;
      display: flex;
      gap: 6px;
      line-height: 1.5;
    }
    .wt-log-time {
      color: #556677;
      flex-shrink: 0;
      white-space: nowrap;
    }
    .wt-log-msg {
      color: #8899aa;
      word-break: break-all;
    }
    .wt-log-info .wt-log-msg { color: #8899aa; }
    .wt-log-success .wt-log-msg { color: #50a050; }
    .wt-log-warn .wt-log-msg { color: #c0a040; }
    .wt-log-error .wt-log-msg { color: #c04040; }

    /* Log header */
    .wt-log-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .wt-log-actions {
      display: flex;
      gap: 3px;
    }

    /* Toggle switch */
    .wt-toggle-row {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 3px 0;
    }
    .wt-toggle-label {
      color: #8899aa;
      font-size: 11px;
      flex-shrink: 0;
      min-width: 56px;
    }
    .wt-toggle {
      position: relative;
      display: inline-block;
      width: 34px;
      height: 18px;
      flex-shrink: 0;
    }
    .wt-toggle input {
      opacity: 0;
      width: 0;
      height: 0;
      position: absolute;
    }
    .wt-toggle-slider {
      position: absolute;
      inset: 0;
      background: #3a4452;
      border-radius: 18px;
      cursor: pointer;
      transition: background 0.2s;
    }
    .wt-toggle-slider::before {
      content: "";
      position: absolute;
      height: 14px;
      width: 14px;
      left: 2px;
      bottom: 2px;
      background: #8899aa;
      border-radius: 50%;
      transition: transform 0.2s, background 0.2s;
    }
    .wt-toggle input:checked + .wt-toggle-slider {
      background: #1a5a8a;
    }
    .wt-toggle input:checked + .wt-toggle-slider::before {
      background: #4ab8f0;
      transform: translateX(16px);
    }

    /* Button row */
    .wt-button-row {
      margin-top: 4px;
    }
    .wt-button-row.wt-row-right {
      display: flex;
      justify-content: flex-end;
    }
    .wt-hint-text.wt-warn {
      color: #fbbf24;
    }

    /* Buttons */
    .wt-btn {
      border: 1px solid #3a4452;
      border-radius: 4px;
      padding: 4px 10px;
      font-size: 11px;
      font-family: inherit;
      cursor: pointer;
      transition: transform 0.08s ease, background-color 0.15s ease, border-color 0.15s ease, filter 0.15s ease;
      color: #c0ccd8;
      background: #28303a;
    }
    .wt-btn:hover {
      background: #313c49;
      border-color: #4a5a6f;
    }
    .wt-btn:active:not(:disabled) {
      transform: scale(0.96);
      filter: brightness(1.15);
    }
    .wt-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    @keyframes wt-btn-press {
      0% { transform: scale(1); }
      35% { transform: scale(0.94); filter: brightness(1.25); }
      100% { transform: scale(1); }
    }
    .wt-btn-pressed {
      animation: wt-btn-press 180ms ease;
    }
    .wt-btn-primary {
      background: #1a5a8a;
      border-color: #1a6aaa;
      width: 100%;
    }
    .wt-btn-primary:hover {
      background: #1f6a9a;
      border-color: #2a7aba;
    }

    /* Full-viewport image lightbox */
    #wt-image-lightbox {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      box-sizing: border-box;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100vw;
      height: 100vh;
      margin: 0;
      padding: 14px 16px;
      background: rgba(8, 10, 14, 0.52);
      color: #dbe6f2;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 12px;
      user-select: none;
      outline: none;
    }
    #wt-image-lightbox * { box-sizing: border-box; }
    .wt-image-lightbox-close {
      position: absolute;
      top: 14px;
      right: 16px;
      z-index: 2;
      width: 34px;
      height: 34px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      border: 1px solid #3a4452;
      border-radius: 50%;
      background: rgba(24, 29, 37, 0.9);
      color: #e6edf5;
      font: 18px/1 system-ui, sans-serif;
      cursor: pointer;
    }
    .wt-image-lightbox-close:hover { background: #3a4452; }
    .wt-image-lightbox-stage {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
    }
    .wt-image-lightbox-head {
      flex: none;
      display: flex;
      flex-direction: column;
      gap: 2px;
      width: 100%;
      min-height: 0;
      text-align: center;
    }
    .wt-image-lightbox-caption {
      max-width: 100%;
      overflow: hidden;
      padding: 0 44px;
      color: #c9d5e2;
      font-size: 12px;
      line-height: 1.4;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .wt-image-lightbox-error {
      padding: 0 44px;
      color: #fca5a5;
      font-size: 11px;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
    .wt-image-lightbox-media {
      flex: 0 1 auto;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-width: 0;
      min-height: 0;
    }
    .wt-image-lightbox-prep .wt-image-lightbox-media { height: 100%; }
    .wt-image-lightbox-img {
      display: block;
      width: auto;
      height: auto;
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      border-radius: 4px;
      box-shadow: 0 8px 40px rgba(0, 0, 0, 0.55);
    }
    .wt-image-lightbox-actions {
      flex: none;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
      align-items: center;
      gap: 8px;
      width: 100%;
      max-width: 680px;
      margin: 0 auto;
    }
    .wt-image-lightbox-nav {
      display: flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
    }
    .wt-image-lightbox-nav:first-child { justify-content: flex-end; }
    .wt-image-lightbox-nav:last-child { justify-content: flex-start; }
    .wt-image-lightbox-icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      width: 30px;
      height: 30px;
      padding: 0;
      border: 1px solid #3a4452;
      border-radius: 4px;
      background: #28303a;
      color: #c0ccd8;
      cursor: pointer;
    }
    .wt-image-lightbox-icon-btn:hover:not(:disabled) {
      background: #313c49;
      border-color: #4a5a6f;
    }
    .wt-image-lightbox-icon-btn:disabled,
    .wt-image-lightbox-actions button:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .wt-image-lightbox-center-actions {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    #wt-image-lightbox .wt-image-lightbox-send,
    #wt-image-lightbox .wt-image-lightbox-copy {
      width: auto;
      min-width: 54px;
      height: 30px;
      padding: 3px 12px;
    }
    .wt-image-lightbox-feedback {
      flex: none;
      min-height: 16px;
      color: #ffffff;
      font-size: 11px;
      line-height: 1.45;
      text-align: center;
    }
    .wt-image-lightbox-feedback-error {
      color: #ef4444;
    }

    /* Drop zone（拖拽返回图片） */
    .wt-drop-zone {
      margin-top: 8px;
      padding: 14px 10px;
      border: 2px dashed #4a5a6f;
      border-radius: 6px;
      text-align: center;
      color: #8899aa;
      background: rgba(255,255,255,0.02);
      cursor: default;
      transition: border-color 0.15s, background 0.15s, color 0.15s;
    }
    .wt-drop-zone-text {
      font-size: 12px;
      user-select: none;
      pointer-events: none;
    }
    #wt-prep-inject {
      flex: 1;
    }
    .wt-drop-zone-hover {
      border-color: #40c0ff;
      background: rgba(64,192,255,0.08);
      color: #d4dde9;
    }
    .wt-drop-zone-success {
      border-color: #40c040;
      color: #40c040;
    }
    .wt-drop-zone-error {
      border-color: #e05a5a;
      color: #e05a5a;
    }
    .wt-drop-zone-off {
      border-color: #333a46;
      color: #5a6675;
      background: rgba(255,255,255,0.01);
    }
    .wt-btn-sm {
      border: 1px solid #3a4452;
      border-radius: 3px;
      padding: 1px 6px;
      font-size: 10px;
      font-family: inherit;
      cursor: pointer;
      color: #c0ccd8;
      background: #28303a;
      transition: all 0.15s;
    }
    .wt-btn-sm:hover {
      background: #313c49;
      border-color: #4a5a6f;
    }
    .wt-btn-danger {
      background: #8a2a2a;
      border-color: #aa3a3a;
    }
    .wt-btn-danger:hover {
      background: #9a3a3a;
    }
  `;

  // ---- Init ----
  const init = () => {
    // Remember the source image URL: some sites (Gemini/即梦) expose no URL in
    // dataTransfer at drop time, but dragstart still has the <img> element.
    document.addEventListener("dragstart", (event) => {
      try {
        const target = event.target;
        if (panelRoot && target && panelRoot.contains(target)) return;
        const path = event.composedPath ? event.composedPath() : [];
        const img = (target && target.closest ? target.closest("img") : null)
          || path.find((node) => node && node.tagName === "IMG");
        if (img && img.src) {
          lastDraggedImageUrl = img.src;
          return;
        }
        const anchor = target && target.closest ? target.closest("a") : null;
        if (anchor && anchor.querySelector) {
          const childImg = anchor.querySelector("img");
          if (childImg && childImg.src) {
            lastDraggedImageUrl = childImg.src;
            return;
          }
        }
        if (anchor && /\.(png|jpe?g|webp|gif|bmp|tiff?)(\?|#|$)/i.test(anchor.href || "")) {
          lastDraggedImageUrl = anchor.href;
        }
      } catch {}
    }, true);
    document.addEventListener("dragend", () => {
      window.setTimeout(() => { lastDraggedImageUrl = ""; }, 500);
    }, true);
    GM_addStyle(PANEL_STYLE);

    addLog("info", "Web Transporter v" + SCRIPT_VERSION + " 已加载");
    addLog("info", "当前页面：" + location.href);

    // Build panel
    buildPanel();
    fillConnectionInputs();
    refreshAll();

    // Start bridge polling
    startBridgePolling();

    // Register GM menu commands
    GM_registerMenuCommand("Web Transporter: 粘贴图片并发送到 PS", () => {
      pasteAndSend();
    });

    GM_registerMenuCommand("Web Transporter: 重置预备区", () => {
      clearPrepArea();
    });

    addLog("success", "面板初始化完成");
    // 首次使用提示：条款在「设置 → 使用声明」中查看
    try {
      if (GM_getValue(USAGE_NOTICE_KEY, false) !== true) {
        addLog("info", "首次使用：请阅读「设置 → 使用声明」；继续使用视为同意条款。");
        GM_setValue(USAGE_NOTICE_KEY, true);
      }
    } catch {}
    refreshAll();

    // Quick paste: inject on any pointerdown or keydown (has user gesture for clipboard.write).
    // pointerdown covers regular DOM clicks; keydown covers Canvas-based apps (ComfyUI
    // etc.) where pointer events may be consumed by the Canvas library before reaching us.
    const quickPasteInject = (event) => {
      if (!state.quickPasteEnabled) return;
      if (imageLightbox) return; // 全屏预览打开时不触发全局图片注入
      // 忽略面板自身的交互，避免与「注入剪贴板」按钮的 clipboard.write 产生竞态
      if (event && event.target && panelRoot && panelRoot.contains(event.target)) return;
      if (event && event.target && event.target.closest && event.target.closest("#wt-image-lightbox")) return;
      if (!(state.imageInfo && state.imageInfo.blobUrl)) return;
      const fp = state.imageInfo.blobUrl;
      if (fp === _lastClipboardFingerprint) return;
      _lastClipboardFingerprint = fp;
      writePrepToClipboard();
    };
    document.addEventListener("pointerdown", quickPasteInject, true);
    document.addEventListener("keydown", quickPasteInject, true);

    // 端口身份探测：即使桥接没在跑，也定期确认 19001 上是不是"别人"
    // （否则健康检查不运行，端口被占用时永远不会提示）
    setInterval(async () => {
      if (state.bridgeConnected) return;
      try {
        // 健康轮询可能因旧端口返回 401/403 而停过；这里也主动找一次备用端口。
        if (await adoptDiscoveredLocalBridge()) {
          void checkBridgeHealth();
          return;
        }
        const occupied = await probePortOccupied();
        setPortConflict(occupied);
      } catch {}
    }, 6000);

    // 守护机制：部分网站（如 Gemini）的 SPA 框架会在加载后清空 body 内容，
    // 导致面板被删除。此定时器每隔 3 秒检查面板是否还在，不在则自动恢复。
    setInterval(() => {
      if (panelRoot && !document.body.contains(panelRoot)) {
        document.body.appendChild(panelRoot);
        addLog("warn", "检测到面板被页面移除，已自动恢复");
        refreshAll();
      }
    }, 3000);
  };

  // ---- Start ----
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
