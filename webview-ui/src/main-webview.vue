<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from "vue";
import {
  USAGE_STATEMENT_TITLE,
  USAGE_STATEMENT_VERSION,
  USAGE_STATEMENT_TEXT,
  USAGE_CONSENT_LABEL,
} from "./usage-statement";

// ---- Host Communication (UXP WebView) ----
// The correct UXP API is window.uxpHost.postMessage().
// window.parent.postMessage does NOT work (window.parent===window).
const _uxpHostAvailable: boolean = typeof window !== "undefined"
  && !!(window as any).uxpHost
  && typeof (window as any).uxpHost.postMessage === "function";

const postToHost = (msg: any): void => {
  if (!_uxpHostAvailable) return;
  try {
    (window as any).uxpHost.postMessage(JSON.stringify(msg));
  } catch { /* silent */ }
};

// ---- Bridge Constants ----
const BRIDGE_PORT_CANDIDATES = [19001, 19002, 19003, 19004, 19005] as const;
const DEFAULT_BRIDGE_PORT = BRIDGE_PORT_CANDIDATES[0];
const bridgePort = ref<number>(DEFAULT_BRIDGE_PORT);
const getBridgeUrl = () => "http://127.0.0.1:" + bridgePort.value;
const BRIDGE_PROTOCOL_VERSION = 1;
const CONSUMER_KEY = "ps-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);

// ---- 使用声明（首次使用必须同意，否则不能进入面板） ----
const USAGE_ACCEPT_KEY = "wt_usage_accepted_v1";
const usageAccepted = ref(false);
const usageLoaded = ref(false);
const usageChecked = ref(false);
const usageModalVisible = ref(false);
const acceptUsage = () => {
  if (!usageChecked.value) return;
  usageAccepted.value = true;
  try { localStorage.setItem(USAGE_ACCEPT_KEY, "1"); } catch {}
  postToHost({ type: "wt-usage-accept" });
};
const openUsageStatement = () => { usageModalVisible.value = true; };
const closeUsageStatement = () => { usageModalVisible.value = false; };
const PANEL_START_TIME = Date.now(); // Used to detect stale Bridge results from previous sessions
const HEALTH_POLL_MS = 5000;
const RESULT_POLL_MS = 2000;

// ---- Bridge Service State ----
const bridgeConnected = ref(false);
const bridgeStarting = ref(false);
const bridgeStartError = ref("");
// 端口被其他程序占用（对面不是本软件）时的明确提示
const portConflict = ref("");
let lastStopAt = 0;
// 每次"停止"自增；用来作废停止前发出、停止后才返回的健康检查结果，
// 否则会把刚关掉的状态又翻回"已连接"（按钮也就不会变灰）。
let bridgeEpoch = 0;
watch(bridgeConnected, (connected) => {
  if (connected) {
    bridgeStartError.value = "";
    // The Photoshop permission dialog takes focus away from the webview.
    // Ask the host to focus it back so the next button click is delivered.
    postToHost({ type: "wt-focus-panel" });
  }
});

// ---- 启动服务（bootstrap）----
// 打开面板后先只显示启动服务页；服务健康后才进入使用声明门 / 完整面板。
type StartupPhase =
  | "starting"
  | "timeout"
  | "port_conflict"
  | "switched"
  | "node_missing"
  | "component_missing"
  | "version_mismatch"
  | "error";
const startupPhase = ref<StartupPhase>("starting");
const startupCompleted = ref(false);
const startupHelpVisible = ref(false);
const startupHelpKind = ref<"" | "popup" | "port" | "permission">("");
const startupSwitchBusy = ref(false);
const startupErrorText = ref("");
let startupAttempt = 0;
let startupPollTimer: ReturnType<typeof setInterval> | null = null;
let startupHelpTimer: ReturnType<typeof setTimeout> | null = null;
let startupTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
let startupPollBusy = false;
const fullPanelVisible = computed(
  () => startupCompleted.value && usageLoaded.value && usageAccepted.value,
);

// ---- Section collapse / display mode ----
type SectionKey = "bridge" | "prep" | "manual" | "receive" | "export" | "settings" | "log";
// v2：随本轮界面精简一起切换默认状态（状态折叠、设置折叠、说明视图默认开启）。
const SECTION_STATE_KEY = "wt_section_collapsed_v2";
const SIMPLE_MODE_KEY = "wt_simple_mode_v2";
const defaultSectionState: Record<SectionKey, boolean> = {
  bridge: true,
  prep: false,
  manual: false,
  receive: false,
  export: false,
  settings: true,
  log: false,
};
const loadSectionState = (): Record<SectionKey, boolean> => {
  try {
    const saved = JSON.parse(localStorage.getItem(SECTION_STATE_KEY) || "{}");
    return { ...defaultSectionState, ...saved };
  } catch {
    return { ...defaultSectionState };
  }
};
const sectionCollapsed = ref<Record<SectionKey, boolean>>(loadSectionState());
const simpleMode = ref(true);
try {
  simpleMode.value = localStorage.getItem(SIMPLE_MODE_KEY) !== "0";
} catch { /* storage unavailable */ }

const toggleSection = (key: SectionKey) => {
  sectionCollapsed.value = {
    ...sectionCollapsed.value,
    [key]: !sectionCollapsed.value[key],
  };
  try {
    localStorage.setItem(SECTION_STATE_KEY, JSON.stringify(sectionCollapsed.value));
  } catch { /* ignore */ }
};

const onSectionHeaderDblClick = (event: MouseEvent) => {
  const header = event.currentTarget as HTMLElement | null;
  const key = header?.dataset.sectionKey as SectionKey | undefined;
  if (!key) return;
  const target = event.target as Element | null;
  const button = target?.closest("button");
  // 日志头部的「顶部 / 底部」按钮有自己的双击行为；折叠箭头允许双击（两次 click + dblclick 净切换一次）。
  if (button && !button.classList.contains("section-toggle")) return;
  event.preventDefault();
  window.getSelection()?.removeAllRanges();
  toggleSection(key);
};

const sectionKeys: SectionKey[] = ["bridge", "prep", "manual", "receive", "export", "settings", "log"];
const allSectionsCollapsed = computed(() => sectionKeys.every((key) => sectionCollapsed.value[key]));
const toggleAllSections = () => {
  const target = !allSectionsCollapsed.value;
  const next = { ...sectionCollapsed.value };
  for (const key of sectionKeys) next[key] = target;
  sectionCollapsed.value = next;
  try { localStorage.setItem(SECTION_STATE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
};
const toggleSimpleView = () => setSimpleMode(!simpleMode.value);

const setSimpleMode = (value: boolean) => {
  simpleMode.value = value;
  try { localStorage.setItem(SIMPLE_MODE_KEY, value ? "1" : "0"); } catch { /* ignore */ }

};

// ---- Bridge startup diagnostics ----
type BridgeDiagStatus = "ok" | "warn" | "error" | "info";
interface BridgeDiagCheck {
  id: string;
  label: string;
  status: BridgeDiagStatus;
  detail: string;
}
const diagVisible = ref(false);
const diagRunning = ref(false);
const diagChecks = ref<BridgeDiagCheck[]>([]);
const diagError = ref("");

let healthTimer: ReturnType<typeof setInterval> | null = null;
let resultTimer: ReturnType<typeof setInterval> | null = null;
let bridgeStartTimer: ReturnType<typeof setTimeout> | null = null;
// 20 秒没处理权限窗 = 超时（窗口可能被收起/藏后台）；与"启动失败"是两回事
let waitPermissionTimer: ReturnType<typeof setTimeout> | null = null;
const bridgeWaitHint = ref("");
// 宿主通过 uxpcommand（uxphidepanel/uxpshowpanel）告知面板是否可见
const panelVisible = ref(true);
// 宿主回报"启动器已执行"= 用户已经处理过权限窗；此后不再提示"看不到弹窗"
let launchAccepted = false;
let autoStartTimer: ReturnType<typeof setTimeout> | null = null;
let skipFirstPlacement = true; // Skip auto-placement for stale result from previous session
let healthFailCount = 0; // Consecutive health check failures — only disconnect after 2

type LargeImageWarning = { name: string; sizeMB: number; width: number; height: number };
const largeImageWarning = ref<LargeImageWarning | null>(null);
const receivedImagePendingManual = ref(false);
let largeImageResolver: ((proceed: boolean) => void) | null = null;

const confirmLargeImage = (info: LargeImageWarning): Promise<boolean> =>
  new Promise((resolve) => {
    largeImageWarning.value = info;
    largeImageResolver = resolve;
  });

const resolveLargeImage = (proceed: boolean) => {
  const resolver = largeImageResolver;
  largeImageResolver = null;
  largeImageWarning.value = null;
  if (resolver) resolver(proceed);
};

// ---- LAN mode state ----
type BridgeMode = "local" | "lan";

interface PeerInfo {
  clientId: string;
  hostname: string;
  ip: string;
  version: string;
  mode: string;
  browser: string;
  lastSeenMs: number;
  online: boolean;
}

const bridgeMode = ref<BridgeMode>("local");
const bridgeToken = ref("");
const lanUrls = ref<string[]>([]);
const peers = ref<PeerInfo[]>([]);
const modeSwitching = ref(false);
const modeSwitchError = ref("");
const modeSwitchNeedsBridge = ref(false);
const modeSwitchTarget = ref<BridgeMode | null>(null);
const tokenVisible = ref(false);
const probeRunning = ref(false);
let peersTimer: ReturnType<typeof setInterval> | null = null;
let portProbeTimer: ReturnType<typeof setInterval> | null = null;
let presenceTimer: ReturnType<typeof setInterval> | null = null;

const onlinePeer = computed(
  () => peers.value.find((peer) => peer.online && peer.clientId !== "ps-panel") || null,
);
const primaryLanUrl = computed(() => lanUrls.value[0] || "");

// ---- 状态区：一句结论 + 三行事实（桥接服务 / 网页端 / 链路）----
type StatusTone = "ok" | "wait" | "err" | "muted";
const bridgePhase = computed<"off" | "starting" | "running" | "failed">(() => {
  if (bridgeStarting.value && !bridgeConnected.value) return "starting";
  if (bridgeConnected.value) return "running";
  if (bridgeStartError.value) return "failed";
  return "off";
});
const statusConclusion = computed<{ tone: StatusTone; text: string }>(() => {
  if (portConflict.value) {
    return { tone: "err", text: "端口被其他程序占用" };
  }
  if (bridgePhase.value === "starting") {
    return { tone: "wait", text: "正在启动桥接，请在 PS 弹窗点「允许」" };
  }
  if (bridgePhase.value === "running") {
    return onlinePeer.value
      ? { tone: "ok", text: "网页端已接入，可以互传" }
      : { tone: "wait", text: "桥接正常，等待网页端接入" };
  }
  if (bridgePhase.value === "failed") {
    return { tone: "err", text: "桥接启动失败：点「启动桥接」重试；若一直转圈，先「停止桥接」再启动" };
  }
  return { tone: "err", text: "桥接服务未启动" };
});
const compactStatus = computed<{ tone: StatusTone; text: string }>(() => {
  if (portConflict.value) return { tone: "err", text: "端口被其他程序占用" };
  if (bridgePhase.value === "starting") return { tone: "wait", text: "正在启动桥接" };
  if (bridgePhase.value === "running") {
    return onlinePeer.value
      ? { tone: "ok", text: "网页已接入，可以传图" }
      : { tone: "wait", text: "桥接已启动，等待网页接入" };
  }
  if (bridgePhase.value === "failed") return { tone: "err", text: "桥接启动失败" };
  return { tone: "err", text: "桥接服务未启动" };
});
const statusBridge = computed<{ tone: StatusTone; text: string }>(() => {
  const lan = bridgeMode.value === "lan";
  if (bridgePhase.value === "running") {
    return { tone: "ok", text: "● 运行中 · " + (lan ? "局域网开放" : "仅本机") };
  }
  if (bridgePhase.value === "starting") {
  return { tone: "wait", text: "◔ 启动中" };
  }
  if (bridgePhase.value === "failed") {
    return { tone: "err", text: "✕ 未运行 · 上次启动失败" };
  }
  return { tone: "muted", text: "○ 未启动" };
});
const statusPeer = computed<{ tone: StatusTone; text: string }>(() => {
  if (bridgePhase.value !== "running") return { tone: "muted", text: "— 未知" };
  const peer = onlinePeer.value as any;
  if (peer) {
    const secs = Math.max(0, Math.round(Number(peer.lastSeenMs || 0) / 1000));
    const ip = String(peer.ip || "");
    const tail = bridgeMode.value === "lan" && ip ? " · " + ip : "";
    return { tone: "ok", text: "● 在线 · " + secs + " 秒前" + tail };
  }
  return bridgeMode.value === "lan"
    ? { tone: "muted", text: "○ 未接入 · 从未收到外部访问" }
    : { tone: "muted", text: "○ 未接入" };
});
const statusLink = computed<string>(() => {
  if (bridgeMode.value === "lan") {
    return primaryLanUrl.value ? "局域网 · 本机地址 " + primaryLanUrl.value : "局域网 · 地址读取中";
  }
  return "本机直连";
});

// 本机模式默认不显示配对区；但切换中/切换失败时必须可见，否则用户看不到错误和重试
const lanPairingVisible = computed(
  () => bridgeMode.value === "lan" || modeSwitching.value || Boolean(modeSwitchError.value),
);

const connectionString = computed(() => {
  const base = primaryLanUrl.value;
  return base && bridgeToken.value ? base + "#" + bridgeToken.value : "";
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const flashPressedButton = (event: Event) => {
  const target = (event.target as Element | null)?.closest?.("button") as HTMLButtonElement | null;
  if (!target || target.disabled) return;
  target.classList.remove("btn-pressed");
  void target.offsetWidth;
  target.classList.add("btn-pressed");
  window.setTimeout(() => target.classList.remove("btn-pressed"), 220);
};

const applyConnectionInfo = (data: any) => {
  bridgeMode.value = data?.mode === "lan" ? "lan" : "local";
  bridgeToken.value = String(data?.token || "");
  lanUrls.value = Array.isArray(data?.lanUrls) ? data.lanUrls.map((item: any) => String(item)) : [];
};

const loadConnectionInfo = async () => {
  try {
    const data = await bridgeFetch("/api/connection-info", {}, 0);
    applyConnectionInfo(data);
  } catch {
    // Bridge 未启动时忽略
  }
};

const waitForBridgeMode = async (mode: BridgeMode, timeoutMs = 6000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const data = await bridgeFetch("/api/health", {}, 0);
      if (data?.mode === mode) return true;
    } catch {
      // rebind 期间可能短暂失败，继续等
    }
    await sleep(250);
  }
  return false;
};

const setBridgeMode = async (mode: BridgeMode, force = false) => {
  if (modeSwitching.value) return;
  if (bridgeMode.value === mode && !force) return;
  // 服务器可能已经切过去了，只是 UI 状态旧：强制重试时先核对，避免空转
  if (bridgeMode.value === mode && force) {
    await checkBridgeHealth();
    await loadConnectionInfo();
    if (bridgeConnected.value) {
      modeSwitchError.value = "";
      modeSwitchNeedsBridge.value = false;
      modeSwitchTarget.value = null;
      addLog("success", "已确认当前为" + (mode === "lan" ? "局域网" : "本机") + "模式");
    }
    return;
  }
  modeSwitching.value = true;
  modeSwitchError.value = "";
  modeSwitchNeedsBridge.value = false;
  modeSwitchTarget.value = mode;
  tokenVisible.value = false;
  addLog("info", mode === "lan" ? "正在切换到局域网模式..." : "正在切换回本机模式...");
  try {
    const data = await bridgeFetch("/api/mode", {
      method: "POST",
      body: JSON.stringify({ mode }),
    }, 0);
    applyConnectionInfo(data);
    modeSwitchTarget.value = null;
    addLog("success", mode === "lan" ? "已切换到局域网模式" : "已切换回本机模式");
    const modeReady = await waitForBridgeMode(mode, 6000);
    if (!modeReady) {
      addLog("warn", "等待模式生效超时，请点「重新检测」确认");
    }
    await checkBridgeHealth();
    startPolling();
    await loadConnectionInfo();
  } catch (err) {
    const message = (err as Error)?.message || "未知错误";
    if (/failed to fetch|network|timeout/i.test(message)) {
      bridgeConnected.value = false;
    }
    modeSwitchNeedsBridge.value = !bridgeConnected.value;
    modeSwitchError.value = bridgeStarting.value
      ? "桥接正在启动，请稍后点「重试切换」"
      : (modeSwitchNeedsBridge.value
        ? "桥接未启动，请先启动桥接"
        : "无法完成切换（" + message + "）");
    addLog("error", "模式切换失败: " + modeSwitchError.value);
  } finally {
    modeSwitching.value = false;
  }
};

const retryModeSwitch = async () => {
  if (modeSwitching.value) return;
  const target = modeSwitchTarget.value || "lan";
  if (!bridgeConnected.value) {
    modeSwitchNeedsBridge.value = true;
    modeSwitchError.value = "桥接未启动，请先启动桥接";
    return;
  }
  await setBridgeMode(target, true);
};

const resyncMode = async () => {
  if (modeSwitching.value) return;
  await checkBridgeHealth();
  await loadConnectionInfo();
  const target = modeSwitchTarget.value;
  if (target && bridgeMode.value === target && bridgeConnected.value) {
    modeSwitchError.value = "";
    modeSwitchNeedsBridge.value = false;
    modeSwitchTarget.value = null;
    addLog("success", "已重新检测：当前为" + (target === "lan" ? "局域网" : "本机") + "模式");
    return;
  }
  if (!bridgeConnected.value) {
    modeSwitchNeedsBridge.value = true;
    modeSwitchError.value = "桥接未启动，请先启动桥接";
    return;
  }
  addLog("warn", "重新检测：当前仍为" + (bridgeMode.value === "lan" ? "局域网" : "本机") + "模式");
};

const writeClipboardText = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* fall through */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
};

const copyText = async (text: string, label: string) => {
  if (!text) {
    addLog("warn", "没有可复制的" + label);
    return;
  }
  if (await writeClipboardText(text)) {
    addLog("success", label + "已复制");
  } else if (label === "令牌" || label === "连接串") {
    addLog("error", "复制失败：请分别手动复制地址和令牌（敏感值未写入日志）");
  } else {
    addLog("error", "复制失败，请手动复制" + label + "：" + text);
  }
};

// 复制前先从桥接取一次最新连接信息：切换模式会重启桥接并重新生成令牌，
// 面板里缓存的旧令牌粘过去就会 403。先写日志，避免点击后短暂无反馈。
const copyWithRefresh = async (label: string, getter: () => string) => {
  addLog("info", "正在读取最新" + label + "…");
  await ensureFreshConnectionInfo();
  await copyText(getter(), label);
};
const ensureFreshConnectionInfo = async () => {
  try {
    await loadConnectionInfo();
  } catch {}
};
const copyAddress = () => copyWithRefresh("地址", () => primaryLanUrl.value);
const copyToken = () => copyWithRefresh("令牌", () => bridgeToken.value);
const copyOneClick = () => copyWithRefresh("连接串", () => connectionString.value);
const toggleTokenVisible = () => {
  tokenVisible.value = !tokenVisible.value;
};

const pollPeers = async () => {
  try {
    const data = await bridgeFetch("/api/peers", {}, 0);
    peers.value = Array.isArray(data?.peers) ? data.peers : [];
  } catch {
    // 端口可能被别的程序占用：主动探一次身份，避免"桥接停着就永远不提示"
    const occupied = await detectPortConflict();
    if (occupied) {
      if (portConflict.value !== occupied) {
        portConflict.value = occupied;
        bridgeConnected.value = false;
        addLog("error", occupied + "。已停止连接，避免把图片发给别的程序；请关闭占用该端口的程序或改用其他端口。");
      }
    } else if (portConflict.value) {
      portConflict.value = "";
    }
  }
};

// PS 面板也去桥接签到：网页端通过 /api/health 的 psOnline 判断"PS 面板在不在"
const postPsPresence = async () => {
  // 面板不可见（宿主用 uxpcommand 通知）时不再打卡：网页端据此判断"PS 面板是否在用"。
  if (!bridgeConnected.value || !panelVisible.value) return;
  try {
    await bridgeFetch(
      "/api/presence",
      {
        method: "POST",
        body: JSON.stringify({
          clientId: "ps-panel",
          hostname: "Photoshop",
          version: "ps-panel",
          mode: bridgeMode.value,
          browser: "photoshop",
        }),
      },
      0,
    );
  } catch {
    // 忽略
  }
};

const runProbe = async () => {
  if (probeRunning.value) return;
  probeRunning.value = true;
  try {
    const created = await bridgeFetch("/api/probe", { method: "POST", body: "{}" }, 0);
    if (!created?.ok || !created?.probeId) throw new Error("创建探针失败");
    addLog("info", "已发起链路自检，等待 B 机应答...");
    for (let i = 0; i < 15; i++) {
      await sleep(700);
      const status = await bridgeFetch(
        "/api/probe-status?probeId=" + encodeURIComponent(created.probeId),
        {},
        0,
      );
      if (status?.status === "acked") {
        addLog("success", "链路自检通过：往返 " + status.rttMs + " ms");
        return;
      }
      if (status?.status === "expired") {
        addLog("warn", "链路自检过期：B 机未在 30 秒内应答");
        return;
      }
    }
    addLog("warn", "链路自检超时：B 机未应答（请确认其脚本已连接）");
  } catch (err) {
    addLog("error", "链路自检失败: " + ((err as Error)?.message || "未知错误"));
  } finally {
    probeRunning.value = false;
  }
};

const bridgeFetch = async (apiPath: string, options: RequestInit = {}, maxRetries = 1) => {
    const url = getBridgeUrl() + apiPath;
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        method: options.method || "GET",
        headers: { "Content-Type": "application/json; charset=utf-8", ...(options.headers || {}) },
        body: options.body || undefined,
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastError = err as Error;
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }
  throw lastError;
};

const detectPortConflict = async (): Promise<string> => {
  const probe = async (url: string, mode: RequestMode) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetch(url, { cache: "no-store", mode, signal: controller.signal });
      return res;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const res = await probe(getBridgeUrl() + "/api/health", "cors");
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    if (json && json.app === "web-transporter") return "";
    return "端口 " + (json?.port || bridgePort.value) + " 被其他程序占用（对面不是 Web Transporter）";
  } catch {
    // 普通请求失败有两种可能：端口没人（连接被拒），或对面不返回 CORS 头。
    // 用 no-cors 再探一次：能连上说明有程序在监听，但绝不是本软件
    // （本软件始终返回 Access-Control-Allow-Origin）。
    try {
      await probe(getBridgeUrl() + "/", "no-cors");
      return "端口 " + bridgePort.value + " 被其他程序占用（对面不是 Web Transporter）";
    } catch {
      return "";
    }
  }
};

const checkBridgeHealth = async (): Promise<boolean> => {
  const epoch = bridgeEpoch;
  try {
    const data = await bridgeFetch("/api/health");
    // 停止期间发出的旧请求，回来时已经过期，直接丢弃
    if (epoch !== bridgeEpoch) return bridgeConnected.value;
    if (data && data.ok && data.app !== "web-transporter") {
      const e: any = new Error("PORT_OCCUPIED");
      e.code = "PORT_OCCUPIED";
      throw e;
    }
    portConflict.value = "";
    // 停止后的 2 秒内不接受健康结果（除非正在启动），避免状态回弹
    if (!bridgeStarting.value && Date.now() - lastStopAt < 2000) return bridgeConnected.value;
    healthFailCount = 0;
    const wasConnected = bridgeConnected.value;
    bridgeConnected.value = Boolean(data && data.ok);
    if (bridgeConnected.value !== wasConnected) {
      if (bridgeConnected.value) {
        bridgeStartError.value = "";
        bridgeWaitHint.value = "";
        if (waitPermissionTimer) { clearTimeout(waitPermissionTimer); waitPermissionTimer = null; }
        addLog("success", "桥接已连接 (端口 " + (data.port || bridgePort.value) + "，模式 " + (data.mode === "lan" ? "局域网" : "本机") + ")");
        bridgeConnectedAt = Date.now();
        logVersionOnce();
        bridgeStarting.value = false;
        if (modeSwitchNeedsBridge.value) {
          modeSwitchNeedsBridge.value = false;
          modeSwitchError.value = "桥接已启动，请点「重试切换」";
        }
        loadConnectionInfo();
      } else {
        addLog("warn", "桥接连接断开");
      }
    }
    return bridgeConnected.value;
  } catch (err) {
    const occupied = (err as any)?.code === "PORT_OCCUPIED" ? "端口 " + bridgePort.value + " 被其他程序占用（对面不是 Web Transporter）" : await detectPortConflict();
    if (occupied) {
      if (portConflict.value !== occupied) {
        portConflict.value = occupied;
        bridgeConnected.value = false;
        addLog("error", occupied + "。已停止连接，避免把图片发给别的程序；请关闭占用该端口的程序或改用其他端口。");
      }
      return false;
    }
    healthFailCount++;
    if (healthFailCount >= 2 && bridgeConnected.value) {
      bridgeConnected.value = false;
      addLog("warn", "桥接连接断开 (连续 2 次超时)");
    }
    // If we were starting and health fails, keep trying
    return false;
  }
};

// ---- Incoming image safety: decode in Chromium, reject non-raster/broken, re-encode PNG ----
const MAX_INCOMING_BYTES = 40 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 12000;
const MAX_IMAGE_PIXELS = 64_000_000;

const detectImageMimeFromBytes = (bytes: Uint8Array): string | null => {
  if (bytes.length < 12) return null;
  const ascii = (offset: number, length: number): string => {
    let s = "";
    for (let i = 0; i < length; i++) s += String.fromCharCode(bytes[offset + i]);
    return s;
  };
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  return null;
};

const readImageDimensions = (bytes: Uint8Array, mime: string): { width: number; height: number } | null => {
  try {
    const u32be = (o: number) => ((bytes[o] << 24) >>> 0) + (bytes[o + 1] << 16) + (bytes[o + 2] << 8) + bytes[o + 3];
    const u32le = (o: number) => bytes[o] + (bytes[o + 1] << 8) + (bytes[o + 2] << 16) + ((bytes[o + 3] << 24) >>> 0);
    if (mime === "image/png") return { width: u32be(16), height: u32be(20) };
    if (mime === "image/gif") return { width: bytes[6] + (bytes[7] << 8), height: bytes[8] + (bytes[9] << 8) };
    if (mime === "image/bmp") return { width: Math.abs(u32le(18) | 0), height: Math.abs(u32le(22) | 0) };
    if (mime === "image/webp") {
      const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if (chunk === "VP8X") {
        return {
          width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
          height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16),
        };
      }
      if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return {
          width: (bytes[26] + (bytes[27] << 8)) & 0x3fff,
          height: (bytes[28] + (bytes[29] << 8)) & 0x3fff,
        };
      }
      return null;
    }
    if (mime === "image/jpeg") {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue; }
        const marker = bytes[i + 1];
        if (marker === 0xd8 || marker === 0xd9) { i += 2; continue; }
        const len = (bytes[i + 2] << 8) + bytes[i + 3];
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
          return { height: (bytes[i + 5] << 8) + bytes[i + 6], width: (bytes[i + 7] << 8) + bytes[i + 8] };
        }
        i += 2 + len;
      }
    }
  } catch {
    return null;
  }
  return null;
};

const decodeBitmap = (blob: Blob): Promise<ImageBitmap | HTMLImageElement> =>
  new Promise((resolve, reject) => {
    if (typeof createImageBitmap === "function") {
      createImageBitmap(blob).then(resolve, reject);
      return;
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("图片解码失败")); };
    img.src = url;
  });

const sanitizeIncomingImage = async (
  rawBase64: string,
  declaredMime: string,
  name: string,
  sourceUrl: string,
): Promise<{ base64: string; mimeType: string; name: string; width: number; height: number }> => {
  if (String(declaredMime || "").toLowerCase().includes("svg")) {
    throw new Error("SVG 不是栅格图，已拒绝置入");
  }
  const base64 = String(rawBase64 || "").replace(/^data:[^;]+;base64,/, "");
  if (!base64) throw new Error("图片数据为空");
  if (base64.length > Math.ceil((MAX_INCOMING_BYTES * 4) / 3) + 1024) {
    throw new Error("图片数据超过 40MB，已拒绝");
  }

  let bytes: Uint8Array;
  try {
    const binary = atob(base64);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } catch {
    throw new Error("图片 base64 数据无效");
  }
  if (bytes.byteLength === 0) throw new Error("图片数据为空");
  if (bytes.byteLength > MAX_INCOMING_BYTES) throw new Error("图片数据超过 40MB，已拒绝");

  const detected = detectImageMimeFromBytes(bytes);
  if (!detected) {
    throw new Error("不是可识别的栅格图片（SVG/HTML/损坏数据已拒绝）");
  }

  const headerSize = readImageDimensions(bytes, detected);
  if (headerSize) {
    if (headerSize.width <= 0 || headerSize.height <= 0 ||
        headerSize.width > MAX_IMAGE_DIMENSION || headerSize.height > MAX_IMAGE_DIMENSION ||
        headerSize.width * headerSize.height > MAX_IMAGE_PIXELS) {
      throw new Error("图片尺寸过大（上限 12000px / 6400 万像素），已拒绝");
    }
  }

  const blob = new Blob([bytes], { type: detected });
  const bitmap = await decodeBitmap(blob);
  try {
    const width = Number((bitmap as any).width || (bitmap as any).naturalWidth || 0);
    const height = Number((bitmap as any).height || (bitmap as any).naturalHeight || 0);
    if (!width || !height || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION ||
        width * height > MAX_IMAGE_PIXELS) {
      throw new Error("图片尺寸无效或过大，已拒绝");
    }

    // 校验通过后**保留原始字节与真实格式**（不再统一转 PNG）：
    // 这样 jpg 仍是 jpg、webp 仍是 webp，文件名后缀不会被改。
    const extMap: Record<string, string> = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/webp": "webp",
      "image/gif": "gif",
      "image/bmp": "bmp",
      "image/tiff": "tiff",
    };
    const ext = extMap[detected] || "png";
    // 网页端已经按统一规则命名（域名_时间戳.后缀）；这里原样沿用，
    // 保证"网页历史 / 面板显示 / 缓存文件 / PS 图层"四处同名。
    const finalName = String(name || "").trim() || "image_" + Date.now() + "." + ext;
    return { base64, mimeType: detected, name: finalName, width, height };
  } finally {
    const closable = bitmap as any;
    if (typeof closable.close === "function") closable.close();
  }
};

let resultProcessing = false;
// 接收失败时的红字（同时写日志），避免"静默失败"
const receiveError = ref("");

// 阻断期间积压的结果：重连后不补置入，直接丢弃并记红字
const STALE_RESULT_MS = 120000;
let bridgeConnectedAt = 0;

const claimLatestResult = async () =>
  bridgeFetch("/api/latest-result?consumer=" + encodeURIComponent(CONSUMER_KEY) + "&claim=1&meta=1", {}, 0);

const pollLatestResult = async () => {
  if (!bridgeConnected.value || resultProcessing) return;
  resultProcessing = true;
  try {
    // Peek first. Do not remove the image until it has passed validation.
    const data = await bridgeFetch("/api/latest-result?consumer=" + encodeURIComponent(CONSUMER_KEY) + "&claim=0", {}, 0);
    const result = data && data.result;
    if (!result) return;

    // 阻断/断连期间积压的图片：重连后不批量补置入，避免干扰操作甚至拖垮 PS
    const createdMs = Number(result.createdAt) || (result.createdAt ? new Date(result.createdAt).getTime() : 0);
    if (createdMs > 0) {
      const ageMs = Date.now() - createdMs;
      const tooOld = ageMs > STALE_RESULT_MS;
      const beforeReconnect = bridgeConnectedAt > 0 && createdMs < bridgeConnectedAt - 5000;
      if (tooOld || beforeReconnect) {
        await claimLatestResult();
        receiveError.value = "收到阻断期间返回的图像，已阻止置入。";
        addLog("error", "收到阻断期间返回的图像，已阻止置入。（延迟 " + Math.round(ageMs / 1000) + " 秒）");
        return;
      }
    }

    if (!result.imageBase64) {
      await claimLatestResult();
      addLog("warn", "收到空图片结果，已丢弃");
      return;
    }

    // 先在 Chromium 里完整解码/校验/转码，再交给 PS 原生置入。
    // 任何非栅格、损坏、超大、SVG 都不会进入 placeEvent。
    let sanitized;
    try {
      sanitized = await sanitizeIncomingImage(
        result.imageBase64,
        result.imageMimeType || "image/png",
        result.imageName || "received.png",
        result.displaySourceUrl || result.sourceUrl || "",
      );
      receiveError.value = "";
    } catch (err) {
      await claimLatestResult();
      const why = (err as Error)?.message || "无法校验图片";
      receiveError.value = "收到的内容不是有效图片，已拒绝置入：" + why;
      addLog("error", "已拦截网页图片: " + why);
      return;
    }

    // Skip auto-placement for the first result after startup only if it's stale
    // (created before the panel started = leftover from previous session)
    if (skipFirstPlacement) {
      skipFirstPlacement = false;
      const resultTime = result.createdAt ? new Date(result.createdAt).getTime() : 0;
      if (resultTime > 0 && resultTime < PANEL_START_TIME) {
        await claimLatestResult();
        addLog("info", "已跳过历史图片的自动置入（如需置入请重新发送）");
        return;
      }
    }

    // Validation passed. Claim it now; meta response avoids downloading the
    // same image twice.
    const claimed = await claimLatestResult();
    if (!claimed?.result || (result.resultId && claimed.result.resultId !== result.resultId)) {
      addLog("warn", "图片结果已被其他会话取走，已跳过");
      return;
    }

    // Push the previously-live image (not the currently previewed history)
    // so navigating history never duplicates or loses the live image.
    if (liveReceivedImage.value) {
      receiveHistoryId++;
      receiveHistory.value.unshift({
        id: receiveHistoryId,
        time: getCurrentTime(),
        name: liveReceivedImage.value.name,
        size: liveReceivedImage.value.size,
        bytes: estimateBase64Size(liveReceivedImage.value.src.split(",")[1] || ""),
        src: liveReceivedImage.value.src,
      });
      let totalBytes = receiveHistory.value.reduce((sum, item) => sum + (item.bytes || 0), 0);
      while (receiveHistory.value.length > 20 || totalBytes > 64 * 1024 * 1024) {
        const removed = receiveHistory.value.pop();
        if (!removed) break;
        totalBytes -= removed.bytes || 0;
      }
    }

    receivedImageSrc.value = "data:image/png;base64," + sanitized.base64;
    receivedImageName.value = sanitized.name;
    receivedImageSize.value = formatSize(estimateBase64Size(sanitized.base64));
    liveReceivedImage.value = {
      src: receivedImageSrc.value,
      name: receivedImageName.value,
      size: receivedImageSize.value,
    };
    hasReceivedImage.value = true;
    currentHistoryIdx.value = -1; // New live image, reset pagination

    addLog("success", "收到并校验网页图片: " + sanitized.name + " (" + sanitized.width + "x" + sanitized.height + ")");

    const originalMB = estimateBase64Size(result.imageBase64) / (1024 * 1024);
    const normalizedMB = estimateBase64Size(sanitized.base64) / (1024 * 1024);
    const warningMB = Math.max(originalMB, normalizedMB);
    if (warningMB > 20) {
      const proceed = await confirmLargeImage({
        name: sanitized.name,
        sizeMB: Math.round(warningMB * 10) / 10,
        width: sanitized.width,
        height: sanitized.height,
      });
      if (!proceed) {
        receivedImagePendingManual.value = true;
        addLog("warn", "已取消自动置入（图片约 " + warningMB.toFixed(1) + " MB）；请在预览区确认后手动点「置入文档」");
        return;
      }
    }
    receivedImagePendingManual.value = false;

    // 校验通过：把原始字节与真实格式交给宿主（宿主会再做魔数校验并按真实格式落临时文件）
    postToHost({
      type: "wt-place-received-image",
      imageBase64: sanitized.base64,
      imageMimeType: sanitized.mimeType,
      imageName: sanitized.name,
    });
  } catch (err) {
    addLog("warn", "接收图片失败: " + ((err as Error)?.message || "未知错误"));
  } finally {
    resultProcessing = false;
  }
};

const startPolling = () => {
  stopPolling();
  checkBridgeHealth();
  healthTimer = setInterval(checkBridgeHealth, HEALTH_POLL_MS);
  resultTimer = setInterval(pollLatestResult, RESULT_POLL_MS);
};

const stopPolling = () => {
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
  if (resultTimer) { clearInterval(resultTimer); resultTimer = null; }
};

// 防重复启动：pointerdown/click 或用户连点都可能进两次
let startInFlight = false;

const startBridge = async (auto = false) => {
  if (startInFlight || bridgeStarting.value || bridgeConnected.value) return;
  if (portConflict.value) {
    addLog("warn", "端口 " + bridgePort.value + " 被其他程序占用，暂不启动桥接；请先关闭占用程序。");
    return;
  }
  startInFlight = true;
  // 立刻进入"启动中"，不要让用户等异步探测结果
  bridgeStarting.value = true;
  bridgeStartError.value = "";
  bridgeWaitHint.value = "";
  launchAccepted = false;
  if (autoStartTimer) { clearTimeout(autoStartTimer); autoStartTimer = null; }
  if (diagVisible.value) closeDiagnostics();
  try {
    // 先探测：桥接已经在跑就直接连上，不要再弹一次权限窗
    if (await checkBridgeHealth()) {
      bridgeStarting.value = false;
      startPolling();
      addLog("info", "检测到桥接已在运行，直接连接（不重复申请权限）");
      return;
    }
    addLog("info", auto
      ? "面板已显示，正在启动桥接（会弹出 Photoshop 权限确认，请点「允许」）..."
      : "正在启动桥接（会弹出 Photoshop 权限确认，请点「允许」）...");

    postToHost({ type: "wt-launch-bridge" });

  // Start health polling to detect when bridge comes up
  startPolling();
  if (bridgeStartTimer) clearTimeout(bridgeStartTimer);
  bridgeStartTimer = setTimeout(() => {
    bridgeStartTimer = null;
    if (bridgeStarting.value && !bridgeConnected.value) {
      // 用户可能还没在 PS 权限窗点「允许」，这里只提示继续等待，不当作失败
      bridgeStartError.value = "仍在等待桥接响应：请在 PS 权限窗点「允许」。若弹窗一直没出现，去「设置」→「遇到问题」点「链路排查」，按结果里的建议处理。";
      addLog("warn", "仍在等待桥接响应（若权限窗没出现，去「设置」→「遇到问题」→「链路排查」）");
    }
  }, 180000);

  // 20 秒仍没处理权限窗：这不是"失败"，是"超时"——窗口可能被收起/藏到后台
  if (waitPermissionTimer) { clearTimeout(waitPermissionTimer); waitPermissionTimer = null; }
  waitPermissionTimer = setTimeout(() => {
    waitPermissionTimer = null;
    if (!bridgeStarting.value || bridgeConnected.value) return;
    if (!launchAccepted) {
      bridgeWaitHint.value =
        "等待权限确认超时：权限窗可能被收起或藏在后台。请先到任务栏的 PS 缩略图里关闭旧弹窗，然后直接点「启动桥接」。";
      addLog("warn", "等待权限确认超时：请检查权限窗是否被收起/藏在后台（任务栏 PS 缩略图 → ✕ 关闭）");
    } else {
      bridgeWaitHint.value = "";
      addLog("info", "权限已通过，正在等待桥接响应…");
    }
  }, 20000);
  } finally {
    startInFlight = false;
  }
};

const closeDiagnostics = () => {
  diagVisible.value = false;
  diagRunning.value = false;
};

const copyDiagnostics = async () => {
  if (!diagChecks.value.length) return;
  const icon = (status: string) =>
    status === "ok" ? "✓" : status === "error" ? "✕" : status === "warn" ? "!" : "i";
  const text = [
    "链路排查结果",
    ...diagChecks.value.map((check) => `[${icon(check.status)}] ${check.label}\n${check.detail}`),
  ].join("\n\n");
  const ok = await writeClipboardText(text);
  addLog(ok ? "success" : "error", ok ? "排查结果已复制到剪贴板" : "复制排查结果失败");
};

// 排查项按"实际出问题的常见程度"排序，不按链路顺序
const DIAG_ORDER = ["health", "permission", "launcherLog", "node", "launcher", "server", "bridgeDir", "plugin", "fs", "startCmd"];
const DIAG_SOLUTIONS: Record<string, string> = {
  health: "① 点「启动桥接」并在权限窗点「允许」；② 若权限窗没出现，检查任务栏 PS 缩略图里是否有旧权限窗并关闭；③ 再「停止桥接」→「启动桥接」。",
  permission: "权限窗可能被挡住：任务栏 PS 图标 → 缩略图 → 点弹窗右上角 ✕ 关闭，然后重新启动桥接。",
  launcherLog: "打开这份日志看最后几行，通常会写明启动失败的原因。",
  node: "安装 Node.js LTS（建议 20 以上）后重启 Photoshop。",
  launcher: "BridgeLauncher.exe 缺失或被拦截：检查杀毒/EDR 是否隔离了它，或重新解压安装包。",
  server: "server.mjs 缺失：重新解压安装包到 Plug-ins。",
  bridgeDir: "安装包不完整：重新解压安装包到 Plug-ins。",
  plugin: "插件目录异常：重新安装插件后重启 PS。",
  startCmd: "缺少手动兜底脚本：重新解压安装包。",
  fs: "UXP 文件系统不可用：重启 Photoshop 再试。",
};
const diagSolution = (check: any) =>
  DIAG_SOLUTIONS[String(check?.id || "")] || "按上面的提示处理后，点「重新排查」再看一次。";

const runBridgeDiagnostics = async () => {
  if (diagRunning.value) return;
  diagVisible.value = true;
  diagRunning.value = true;
  diagChecks.value = [];
  diagError.value = "";
  try {
    const res = await awaitHost("wt-run-bridge-diagnostics", {}, "wt-bridge-diagnostics-result", 15000);
    if (res?.result?.checks) {
      const checks = [...res.result.checks];
      const health = checks.find((check: any) => check.id === "health");
      if (health) {
        const healthy = bridgeConnected.value || await checkBridgeHealth();
        health.status = healthy ? "ok" : "warn";
        health.detail = healthy
          ? "桥接已响应，面板连接正常。"
      : "未检测到桥接响应。可能未启动、端口 " + bridgePort.value + " 被占用，或被权限/安全软件拦截。";
      }
      checks.sort((a: any, b: any) => {
        const ia = DIAG_ORDER.indexOf(String(a.id || ""));
        const ib = DIAG_ORDER.indexOf(String(b.id || ""));
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      diagChecks.value = checks;
      // 结果同时写入日志，方便关掉弹窗后回看/复制
      for (const check of diagChecks.value) {
        const level = check.status === "error" ? "error" : check.status === "warn" ? "warn" : "info";
        const mark = check.status === "ok" ? "✓" : check.status === "error" ? "✕" : "!";
        addLog(level, "[链路排查] " + mark + " " + check.label + "：" + check.detail);
      }
      addLog("info", "链路排查完成，结果已同时写入日志");
    } else {
      diagError.value = String(res?.error || "排查没有返回结果。");
      addLog("warn", "链路排查没有返回结果");
    }
  } catch (err) {
    diagError.value = (err as Error)?.message || "排查失败。";
    addLog("error", "链路排查失败：" + diagError.value);
  } finally {
    diagRunning.value = false;
  }
};

// 从状态区跳到设置（权限窗提示用）
const scrollToSettings = () => {
  const el = document.getElementById("ps-settings-section");
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
};

const stopBridge = () => {
  const now = Date.now();
  if (now - lastStopAt < 500) return;
  lastStopAt = now;
  bridgeEpoch++; // 作废停止前发出、之后才返回的健康检查
  if (bridgeStartTimer) { clearTimeout(bridgeStartTimer); bridgeStartTimer = null; }
  if (waitPermissionTimer) { clearTimeout(waitPermissionTimer); waitPermissionTimer = null; }
  if (diagVisible.value) closeDiagnostics();
  addLog("info", "正在停止桥接...");
  // Direct HTTP shutdown
      fetch(`${getBridgeUrl()}/api/shutdown`, { method: "POST", keepalive: true })
    .then(() => addLog("success", "桥接已停止"))
    // 已经停了/连接先断时请求会失败，这不是错误
    .catch(() => addLog("info", "桥接已停止（连接已提前断开）"));
  bridgeConnected.value = false;
  bridgeStarting.value = false;
  bridgeWaitHint.value = "";
  launchAccepted = false;
  stopPolling();
};

// ---- Preparation Area State ----
const hasImage = ref(false);
const imagePlaceholderSrc = ref("");
const imagePlaceholderName = ref("");
const imagePlaceholderWidth = ref(0);
const imagePlaceholderHeight = ref(0);
const sendPreviewOpen = ref(false);
const openSendPreview = () => {
  if (hasImage.value && imagePlaceholderSrc.value) sendPreviewOpen.value = true;
};

// 传输前压缩（默认关闭）：勾选后长边缩到 2048；不勾选时按原尺寸，超过体积上限自动兜底压缩
const COMPRESS_KEY = "wt_compress_before_send";
const compressBeforeSend = ref(false);
try { compressBeforeSend.value = localStorage.getItem(COMPRESS_KEY) === "1"; } catch {}
watch(compressBeforeSend, (v) => {
  try { localStorage.setItem(COMPRESS_KEY, v ? "1" : "0"); } catch {}
});

// 捕获范围：当前图层 / 合并图层。radio 组保证始终有且只有一个值。
const CAPTURE_LAYER_MODE_KEY = "wt_capture_layer_mode";
const captureLayerMode = ref<"current" | "merged">("merged");
try {
  const savedLayerMode = localStorage.getItem(CAPTURE_LAYER_MODE_KEY);
  if (savedLayerMode === "current" || savedLayerMode === "merged") {
    captureLayerMode.value = savedLayerMode;
  }
} catch { /* storage unavailable */ }
watch(captureLayerMode, (v) => {
  try { localStorage.setItem(CAPTURE_LAYER_MODE_KEY, v); } catch {}
});

// ---- Selection warning / confirm ----
const selWarning = ref(""); // Selection warning text
const selConfirmPending = ref(false); // Waiting for confirm on missing selection

const clearSelWarning = () => {
  selWarning.value = "";
  selConfirmPending.value = false;
};

// Shared: lightweight selection check via host
const checkSelectionThen = (callback: (hasSelection: boolean) => void) => {
  const requestId = "sel-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
  const timeout = setTimeout(() => {
    window.removeEventListener("message", handler);
    callback(false); // Timeout → assume no selection
  }, 8000);
  const handler = (e: MessageEvent) => {
    const msg = e.data;
    if (msg && msg.type === "wt-selection-check-result" && msg.requestId === requestId) {
      clearTimeout(timeout);
      window.removeEventListener("message", handler);
      if (msg.error) {
        callback(false);
      } else {
        callback(msg.hasRealSelection === true);
      }
    }
  };
  window.addEventListener("message", handler);
  postToHost({ type: "wt-check-selection", requestId });
};

const actuallyExportSelection = () => {
  clearSelWarning();
  postToHost({
    type: "wt-export-selection",
    compress: compressBeforeSend.value,
    layerMode: captureLayerMode.value,
  });
  addLog("info", "正在导出选区...");
};

const fetchSelectionImage = () => {
  // Second click while confirm pending — force export
  if (selConfirmPending.value) {
    actuallyExportSelection();
    return;
  }
  // Check selection first
  selWarning.value = "正在检测选区...";
  checkSelectionThen((hasSelection) => {
    if (hasSelection) {
      selWarning.value = "";
      actuallyExportSelection();
    } else {
      selWarning.value = "⚠ 当前无有效选区，将导出整个文档";
      selConfirmPending.value = true;
      addLog("warn", "当前无有效选区，再次点击「捕获并发送」将导出整个文档");
    }
  });
};

const clearImage = () => {
  hasImage.value = false;
  imagePlaceholderSrc.value = "";
  imagePlaceholderName.value = "";
  sendPreviewOpen.value = false;
};

const oneClickSending = ref(false);

// Async wrapper for selection check
const checkSelectionAsync = (): Promise<boolean> => {
  return new Promise((resolve) => {
    checkSelectionThen(resolve);
  });
};

const sendCurrentImage = async () => {
  if (!bridgeConnected.value) {
    addLog("error", "桥接未连接，无法发送");
    return false;
  }
  if (!hasImage.value || !imagePlaceholderSrc.value) {
    selWarning.value = "请先点「捕获并发送」";
    addLog("warn", "没有可发送的图片，请先点「捕获并发送」");
    return false;
  }

  addLog("info", "正在发送到网页...");
  try {
    let imageBase64 = "";
    const match = imagePlaceholderSrc.value.match(/^data:image\/\w+;base64,(.+)$/);
    if (match) imageBase64 = match[1];

    const taskId = "task-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    const payload = {
      taskId,
      source: "ps-plugin",
      createdAt: new Date().toISOString(),
      imageBase64,
      imageMimeType: "image/png",
      imageName: hasImage.value ? imagePlaceholderName.value : "",
      imageWidth: imagePlaceholderWidth.value,
      imageHeight: imagePlaceholderHeight.value,
    };

    const data = await bridgeFetch("/api/tasks", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    const returnedTaskId = String(data?.taskId || taskId);
    selWarning.value = "";
    addLog("success", "已发送到网页: " + returnedTaskId);
    return true;
  } catch (err) {
    addLog("error", "发送失败: " + ((err as Error)?.message || "未知错误"));
    return false;
  }
};

const sendExistingImage = async () => {
  if (oneClickSending.value) return;
  oneClickSending.value = true;
  try {
    await sendCurrentImage();
  } finally {
    oneClickSending.value = false;
  }
};

const exportAndSend = async () => {
  if (!bridgeConnected.value) {
    addLog("error", "桥接未连接，无法发送");
    return;
  }
  sendPreviewOpen.value = false;

  // 无选区时阻断，需二次点击确认（导出整幅文档）
  if (selConfirmPending.value) {
    clearSelWarning();
  } else {
    selWarning.value = "正在检测选区...";
    const hasSel = await checkSelectionAsync();
    if (!hasSel) {
      selWarning.value = "当前无有效选区，将导出整个文档";
      addLog("warn", "当前无有效选区，再次点击「捕获并发送」将导出整个文档");
      selConfirmPending.value = true;
      return;
    }
    selWarning.value = "";
  }

  oneClickSending.value = true;
  try {
    // Clear cached image so the export writes fresh data
    hasImage.value = false;
    imagePlaceholderSrc.value = "";
    addLog("info", "正在导出选区...");
    postToHost({
      type: "wt-export-selection",
      compress: compressBeforeSend.value,
      layerMode: captureLayerMode.value,
    });

    const exportResult = await new Promise<boolean>((resolve) => {
      const onExportMsg = (e: MessageEvent) => {
        const msg = e.data;
        if (msg && msg.type === "wt-selection-image") {
          window.removeEventListener("message", onExportMsg);
          if (msg.error) {
            addLog("error", "选区导出失败: " + msg.error);
            resolve(false);
          } else if (msg.dataUrl) {
            resolve(true);
          } else {
            resolve(false);
          }
        }
      };
      window.addEventListener("message", onExportMsg);
      setTimeout(() => {
        window.removeEventListener("message", onExportMsg);
        resolve(false);
      }, 15000);
    });

    if (!exportResult) {
      addLog("warn", "选区导出失败或超时，发送已取消");
      return;
    }

    await sendCurrentImage();
  } finally {
    oneClickSending.value = false;
  }
};

// ---- Receive Area State ----
const hasReceivedImage = ref(false);
const receivedImageSrc = ref("");
const receivedImageName = ref("");
const receivedImageSize = ref("");
const liveReceivedImage = ref<{ src: string; name: string; size: string } | null>(null);
const receivePreviewOpen = ref(false);
const openReceivePreview = () => {
  if (hasReceivedImage.value && receivedImageSrc.value) receivePreviewOpen.value = true;
};
const closeReceivePreview = () => {
  receivePreviewOpen.value = false;
};
// 点击浮层空白（包括图片/按钮以外的卡片背景）关闭；点到图片、按钮或控制区不关闭。
const previewBackdropShouldClose = (target: EventTarget | null): boolean => {
  if (!(target instanceof Element)) return true;
  return !target.closest("button, img, .preview-overlay-actions");
};
const onSendPreviewBackdropClick = (event: MouseEvent) => {
  if (previewBackdropShouldClose(event.target)) sendPreviewOpen.value = false;
};
const onReceivePreviewBackdropClick = (event: MouseEvent) => {
  if (previewBackdropShouldClose(event.target)) closeReceivePreview();
};

// ---- Receive History ----
interface ReceiveHistoryEntry {
  id: number;
  time: string;
  name: string;
  size: string;
  bytes: number;
  src: string;
}
let receiveHistoryId = 0;
const receiveHistory = ref<ReceiveHistoryEntry[]>([]);

// ---- Receive History Pagination ----
const currentHistoryIdx = ref(-1); // -1 = latest (live preview), 0..N-1 = history item

const previewHistoryEntry = (idx: number) => {
  if (idx < 0 || idx >= receiveHistory.value.length) return;
  const entry = receiveHistory.value[idx];
  currentHistoryIdx.value = idx;
  hasReceivedImage.value = true;
  receivedImageSrc.value = entry.src;
  receivedImageName.value = entry.name;
  receivedImageSize.value = entry.size;
};

const goToHistoryFirst = () => {
  returnToLiveImage();
};

const goToHistoryPrev = () => {
  if (currentHistoryIdx.value > 0) {
    previewHistoryEntry(currentHistoryIdx.value - 1);
  } else if (currentHistoryIdx.value === 0 && liveReceivedImage.value) {
    returnToLiveImage();
  }
};

const goToHistoryNext = () => {
  if (currentHistoryIdx.value === -1) {
    if (receiveHistory.value.length > 0) previewHistoryEntry(0);
  } else if (currentHistoryIdx.value < receiveHistory.value.length - 1) {
    previewHistoryEntry(currentHistoryIdx.value + 1);
  }
};

const goToHistoryLast = () => {
  if (receiveHistory.value.length > 0) previewHistoryEntry(receiveHistory.value.length - 1);
};

const returnToLiveImage = () => {
  if (!liveReceivedImage.value) return;
  currentHistoryIdx.value = -1;
  receivedImageSrc.value = liveReceivedImage.value.src;
  receivedImageName.value = liveReceivedImage.value.name;
  receivedImageSize.value = liveReceivedImage.value.size;
  hasReceivedImage.value = true;
};

const placeCurrentReceivedImage = () => {
  if (!receivedImageSrc.value) {
    addLog("warn", "没有可置入的图片");
    return;
  }
  receivedImagePendingManual.value = false;
  const match = receivedImageSrc.value.match(/^data:image\/\w+;base64,(.+)$/);
  if (!match) {
    addLog("error", "图片数据无效，无法置入");
    return;
  }
  const mimeMatch = receivedImageSrc.value.match(/^data:(image\/\w+);/);
  addLog("info", "正在将图片置入文档: " + (receivedImageName.value || "未命名"));
  postToHost({
    type: "wt-place-received-image",
    imageBase64: match[1],
    imageMimeType: mimeMatch ? mimeMatch[1] : "image/png",
    imageName: receivedImageName.value || "received.png",
    cache: false, // 历史图手动重放不再重复写缓存
  });
};

// 仅当插件 WebView 拥有键盘焦点时，keydown 才会到达这里。发送/接收大图各自解释按键。
const onPreviewKeydown = (event: KeyboardEvent) => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;

  if (sendPreviewOpen.value) {
    if (event.key === "Escape") {
      event.preventDefault();
      sendPreviewOpen.value = false;
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.repeat || oneClickSending.value) return;
      void sendExistingImage();
      return;
    }
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) {
      event.preventDefault();
    }
    return;
  }

  if (!receivePreviewOpen.value) return;

  switch (event.key) {
    case "Escape":
      event.preventDefault();
      closeReceivePreview();
      break;
    case "Enter":
      event.preventDefault();
      if (!event.repeat) placeCurrentReceivedImage();
      break;
    case "ArrowLeft":
    case "PageUp":
      event.preventDefault();
      goToHistoryPrev();
      break;
    case "ArrowRight":
    case "PageDown":
      event.preventDefault();
      goToHistoryNext();
      break;
    case "Home":
      event.preventDefault();
      goToHistoryFirst();
      break;
    case "End":
      event.preventDefault();
      goToHistoryLast();
      break;
    case "ArrowUp":
    case "ArrowDown":
      event.preventDefault();
      break;
  }
};

// ---- Cache State (psOut / webIn / external) ----
interface CacheCategoryStats {
  count: number;
  totalSizeMB: string;
  path: string;
}

type CacheCategory = "psOut" | "webIn" | "external";

const emptyCacheStats = (): CacheCategoryStats => ({ count: 0, totalSizeMB: "0.00", path: "" });
const cacheStats = ref<Record<CacheCategory, CacheCategoryStats>>({
  psOut: emptyCacheStats(),
  webIn: emptyCacheStats(),
  external: emptyCacheStats(),
});

const cacheClearPending = ref<CacheCategory | "">("");
let cacheClearTimer: ReturnType<typeof setTimeout> | null = null;
const cacheClearAllVisible = ref(false);
const cacheClearAllRunning = ref(false);

// ---- Extension panels / snapshot export ----
const EXT_MANUAL_KEY = "wt_ext_manual_panel_v2";
const EXT_EXPORT_KEY = "wt_ext_export_panel_v2";
const SNAPSHOT_DEST_KEY = "wt_snapshot_destination";
const SNAPSHOT_MERGE_KEY = "wt_snapshot_merge";
const LOG_PANEL_KEY = "wt_log_panel_v2";
const manualPanelEnabled = ref(false);
const exportPanelEnabled = ref(false);
const snapshotDestination = ref<"default" | "document">("default");
const snapshotMerge = ref(false);
const logPanelEnabled = ref(false);
try {
  manualPanelEnabled.value = localStorage.getItem(EXT_MANUAL_KEY) === "1";
  exportPanelEnabled.value = localStorage.getItem(EXT_EXPORT_KEY) === "1";
  snapshotDestination.value = localStorage.getItem(SNAPSHOT_DEST_KEY) === "document" ? "document" : "default";
  snapshotMerge.value = localStorage.getItem(SNAPSHOT_MERGE_KEY) === "1";
  logPanelEnabled.value = localStorage.getItem(LOG_PANEL_KEY) === "1";
} catch { /* storage unavailable */ }
watch(manualPanelEnabled, (v) => { try { localStorage.setItem(EXT_MANUAL_KEY, v ? "1" : "0"); } catch {} });
watch(exportPanelEnabled, (v) => { try { localStorage.setItem(EXT_EXPORT_KEY, v ? "1" : "0"); } catch {} });
watch(snapshotDestination, (v) => { try { localStorage.setItem(SNAPSHOT_DEST_KEY, v); } catch {} });
watch(snapshotMerge, (v) => { try { localStorage.setItem(SNAPSHOT_MERGE_KEY, v ? "1" : "0"); } catch {} });
watch(logPanelEnabled, (v) => { try { localStorage.setItem(LOG_PANEL_KEY, v ? "1" : "0"); } catch {} });
const snapshotExporting = ref(false);
const snapshotError = ref("");
const snapshotLastPath = ref("");
const snapshotLastFolder = ref("");

const setManualPanelEnabled = (value: boolean) => { manualPanelEnabled.value = value; };
const setExportPanelEnabled = (value: boolean) => { exportPanelEnabled.value = value; };
const setSnapshotDestination = (value: "default" | "document") => { snapshotDestination.value = value; };
const toggleLogPanel = () => { logPanelEnabled.value = !logPanelEnabled.value; };

const openLastSnapshotFolder = async () => {
  if (!snapshotLastFolder.value) return;
  try {
    const res = await awaitHost("wt-open-snapshot-folder", { folder: snapshotLastFolder.value }, "wt-snapshot-folder-result", 20000);
    if (!res?.result?.ok) addLog("error", "打开快照文件夹失败: " + (res?.result?.error || "未知错误"));
  } catch (err) {
    addLog("error", "打开快照文件夹失败: " + ((err as Error)?.message || "未知错误"));
  }
};

const runSnapshotExport = async () => {
  if (snapshotExporting.value) return;
  snapshotExporting.value = true;
  snapshotError.value = "";
  snapshotLastPath.value = "";
  try {
    const res = await awaitHost("wt-export-snapshot", {
      destination: snapshotDestination.value,
      merge: snapshotMerge.value,
    }, "wt-snapshot-result", 120000);
    if (res?.result?.path) {
      snapshotLastPath.value = String(res.result.path);
      snapshotLastFolder.value = String(res.result.folder || "");
      addLog("success", "快照已导出: " + res.result.path);
    } else {
      snapshotError.value = String(res?.error || "导出快照失败");
      addLog("error", "导出快照失败: " + snapshotError.value);
    }
  } catch (err) {
    snapshotError.value = (err as Error)?.message || "导出快照失败";
    addLog("error", "导出快照失败: " + snapshotError.value);
  } finally {
    snapshotExporting.value = false;
  }
};

const requestCacheStats = () => postToHost({ type: "wt-get-cache-stats" });

const openCacheFolder = (category: CacheCategory) => {
  postToHost({ type: "wt-open-cache-folder", category });
};

const clearCache = (category: CacheCategory) => {
  if (cacheClearPending.value === category) {
    cacheClearPending.value = "";
    if (cacheClearTimer) { clearTimeout(cacheClearTimer); cacheClearTimer = null; }
    if (category === "external" && manualItems.value.length > 0) {
      manualItems.value = [];
      addLog("warn", "清空外部缓存时已同时清空备选区");
    }
    postToHost({ type: "wt-clear-cache", category });
    return;
  }
  cacheClearPending.value = category;
  if (cacheClearTimer) clearTimeout(cacheClearTimer);
  cacheClearTimer = setTimeout(() => { cacheClearPending.value = ""; }, 3000);
};

const openCacheRootFolder = () => postToHost({ type: "wt-open-cache-root" });

const requestClearAllCaches = () => {
  cacheClearAllVisible.value = true;
};

const cancelClearAllCaches = () => {
  if (cacheClearAllRunning.value) return;
  cacheClearAllVisible.value = false;
};

const confirmClearAllCaches = () => {
  cacheClearAllRunning.value = true;
  manualItems.value = [];
  postToHost({ type: "wt-clear-all-caches" });
};

// ---- Manual placement queue (external) ----
interface ManualItem {
  id: number;
  name: string;
  mimeType: string;
  cacheName: string;
  thumb: string;
}

const MANUAL_MAX_ITEMS = 20;
const MAX_MANUAL_FILE_BYTES = 40 * 1024 * 1024;
// 一次拖入的总大小上限：图层越多、PS 文档膨胀越快，超过就让用户分批
const MAX_MANUAL_BATCH_BYTES = 150 * 1024 * 1024;
const IMAGE_MIME_RE = /^image\/(png|jpe?g|webp|bmp|gif)$/i;
// 缩略图生成失败时的占位（避免把整张大图 base64 留在队列里撑爆内存）
const THUMB_FALLBACK =
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#161920"/><text x="48" y="52" font-size="10" fill="#556677" text-anchor="middle">IMG</text></svg>',
  );

const manualItems = ref<ManualItem[]>([]);
let manualItemSeq = 0;
const manualPlacing = ref(false);
const manualPicking = ref(false);
const manualProgress = ref("");
const manualError = ref("");
const dropHover = ref(false);

// req/resp 关联：postMessage 没有原生请求号，这里用 requestId 做一次性回执
const pendingHostReplies = new Map<string, (msg: any) => void>();
const HOST_REPLY_TYPES = new Set([
  "wt-external-image-added",
  "wt-manual-images-picked",
  "wt-place-cache-result",
  "wt-clipboard-place-result",
  "wt-bridge-diagnostics-result",
  "wt-cache-root-result",
  "wt-cache-all-cleared",
  "wt-snapshot-result",
  "wt-snapshot-folder-result",
  "wt-bridge-port-result",
  "wt-set-bridge-port-result",
]);

const cacheCategoryLabel = (category: string): string =>
  category === "psOut" ? "PS 发出" : category === "webIn" ? "网页传来" : "外部图片";

const newRequestId = (prefix: string) =>
  prefix + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);

const awaitHost = (
  requestType: string,
  payload: Record<string, any>,
  replyType: string,
  timeoutMs = 25000,
): Promise<any> => {
  const requestId = newRequestId("req");
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHostReplies.delete(requestId);
      resolve({ ok: false, error: "等待宿主响应超时" });
    }, timeoutMs);
    pendingHostReplies.set(requestId, (msg) => {
      clearTimeout(timer);
      pendingHostReplies.delete(requestId);
      resolve(msg);
    });
    postToHost({ type: requestType, requestId, ...payload });
  });
};

const readFileAsDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });

const blobToDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });

const makeThumbnail = (dataUrl: string): Promise<string> =>
  new Promise((resolve) => {
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const maxSide = 96;
          const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round((img.width || 1) * scale));
          canvas.height = Math.max(1, Math.round((img.height || 1) * scale));
          const ctx = canvas.getContext("2d");
          if (!ctx) { resolve(THUMB_FALLBACK); return; }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL("image/jpeg", 0.7));
        } catch {
          resolve(THUMB_FALLBACK);
        }
      };
      img.onerror = () => resolve(THUMB_FALLBACK);
      img.src = dataUrl;
    } catch {
      resolve(THUMB_FALLBACK);
    }
  });

// 手动置入命名：原文件名 + "-" + 时间戳；超长时优先保留头部，尾部可截断
const buildManualName = (original: string) => {
  const raw = String(original || "image");
  const dot = raw.lastIndexOf(".");
  const hasExt = dot > 0 && dot > raw.length - 8;
  const ext = hasExt ? raw.slice(dot) : "";
  const base = hasExt ? raw.slice(0, dot) : raw;
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  const stamp =
    String(d.getFullYear()) + p2(d.getMonth() + 1) + p2(d.getDate()) +
    p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  const suffix = "-" + stamp + ext;
  // 图层名安全上限按 100 字符算；横杠与时间戳永远保留，原文件名只截尾部
  const room = Math.max(8, 100 - suffix.length);
  return base.slice(0, room) + suffix;
};

const addManualFiles = async (files: File[]) => {
  if (files.length === 0) return;
  manualError.value = "";
  // 一次拖太多会让 PS 文档体积暴涨，直接拒绝并让用户分批
  if (files.length > MANUAL_MAX_ITEMS) {
    manualError.value = "一次最多拖入 " + MANUAL_MAX_ITEMS + " 张（本次 " + files.length + " 张），请分批置入。";
    addLog("error", "一次拖入 " + files.length + " 张，超过上限 " + MANUAL_MAX_ITEMS + " 张，已拒绝");
    return;
  }
  const totalBytes = files.reduce((sum, file) => sum + (file.size || 0), 0);
  if (totalBytes > MAX_MANUAL_BATCH_BYTES) {
    manualError.value = "这批图片合计超过 150MB，请分批置入，避免 Photoshop 卡顿或崩溃。";
    addLog("error", "本批合计 " + (totalBytes / (1024 * 1024)).toFixed(0) + "MB，超过 150MB，已拒绝");
    return;
  }
  const accepted = files.filter((file) => IMAGE_MIME_RE.test(file.type));
  const oversized = accepted.filter((file) => file.size > MAX_MANUAL_FILE_BYTES);
  const usable = accepted.filter((file) => file.size <= MAX_MANUAL_FILE_BYTES);
  const rejected = files.length - accepted.length;
  if (rejected > 0) {
    addLog("warn", "已忽略 " + rejected + " 个非图片文件（支持 png/jpg/webp/bmp/gif，暂不支持 PSD）");
  }
  if (oversized.length > 0) {
    manualError.value = "图片大小超过 40MB，有引发 PS 崩溃的风险，已停止置入；建议压缩后再置入。";
    addLog("error", "已拒绝 " + oversized.length + " 张超过 40MB 的图片");
  }
  if (usable.length === 0) return;

  const room = MANUAL_MAX_ITEMS - manualItems.value.length;
  if (room <= 0) {
    manualError.value = "备选区已满（最多 " + MANUAL_MAX_ITEMS + " 张）。";
    addLog("warn", "备选区已满（最多 " + MANUAL_MAX_ITEMS + " 张）");
    return;
  }

  for (const file of usable.slice(0, room)) {
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const manualName = buildManualName(file.name);
      const reply = await awaitHost(
        "wt-add-external-image",
        { name: manualName, dataUrl },
        "wt-external-image-added",
      );
      if (!reply.ok) {
        addLog("error", "加入备选区失败: " + file.name + " / " + (reply.error || "未知错误"));
        continue;
      }
      const thumb = await makeThumbnail(dataUrl);
      manualItems.value.push({
        id: ++manualItemSeq,
        name: manualName,
        mimeType: reply.mimeType || file.type || "image/png",
        cacheName: reply.cacheName || "",
        thumb,
      });
      addLog("success", "已加入备选区: " + manualName);
    } catch (err) {
      manualError.value = "加入备选区失败：" + file.name + " / " + ((err as Error)?.message || "未知错误");
      addLog("error", manualError.value);
    }
  }
};

const collectDroppedFiles = (dt: DataTransfer | null): File[] => {
  if (!dt) return [];
  const files: File[] = [];
  if (dt.files && dt.files.length > 0) {
    files.push(...Array.from(dt.files));
    return files;
  }
  // 某些平台/宿主只填充 items，不填 files
  if (dt.items) {
    for (const item of Array.from(dt.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files;
};

const handleManualDrop = async (e: DragEvent) => {
  dropHover.value = false;
  e.preventDefault();
  const files = collectDroppedFiles(e.dataTransfer);
  if (files.length === 0) {
    addLog("warn", "没有从拖放中拿到文件（该宿主可能不支持拖放）");
    return;
  }
  await addManualFiles(files);
};

const openManualFilePicker = async () => {
  if (manualPicking.value || manualPlacing.value) return;
  manualPicking.value = true;
  manualError.value = "";
  try {
    const reply = await awaitHost("wt-pick-manual-images", {}, "wt-manual-images-picked", 300000);
    if (!reply) return;
    if (!reply.ok) {
      manualError.value = "打开文件选择器失败：" + (reply.error || "未知错误");
      addLog("error", manualError.value);
      return;
    }
    if (reply.rejected) {
      addLog("warn", "已忽略 " + reply.rejected + " 个非图片文件（支持 png/jpg/webp/bmp/gif，暂不支持 PSD）");
    }
    const picked = Array.isArray(reply.files) ? reply.files : [];
    if (picked.length === 0) return;
    const files: File[] = [];
    for (const item of picked) {
      try {
        const blob = await (await fetch(String(item.dataUrl || ""))).blob();
        if (!blob.size) continue;
        files.push(new File([blob], String(item.name || "image.png"), {
          type: String(item.mimeType || blob.type || "image/png"),
        }));
      } catch {
        addLog("warn", "读取所选图片失败: " + String(item.name || "未知文件"));
      }
    }
    if (files.length) await addManualFiles(files);
  } catch (err) {
    manualError.value = "打开文件选择器失败：" + ((err as Error)?.message || "未知错误");
    addLog("error", manualError.value);
  } finally {
    manualPicking.value = false;
  }
};

const removeManualItem = (id: number) => {
  manualItems.value = manualItems.value.filter((item) => item.id !== id);
};

const placeManualQueue = async () => {
  if (manualPlacing.value || manualItems.value.length === 0) return;
  manualPlacing.value = true;
  manualError.value = "";
  const total = manualItems.value.length;
  let done = 0;
  let failed = 0;

  try {
    while (manualItems.value.length > 0) {
      const item = manualItems.value[0];
      done++;
      manualProgress.value = "置入中 (" + done + "/" + total + ")";
      const reply = await awaitHost(
        "wt-place-cache-image",
        {
          category: "external",
          cacheName: item.cacheName,
          mimeType: item.mimeType,
          name: item.name,
          index: done,
          total,
        },
        "wt-place-cache-result",
        30000,
      );
      // 成功或失败都出队；失败时在面板下方保留红色原因。
      manualItems.value = manualItems.value.filter((entry) => entry.id !== item.id);
      if (reply.ok) {
        addLog("success", "已置入: " + item.name);
      } else {
        failed++;
        manualError.value = "置入失败：" + item.name + " / " + (reply.error || "未知错误");
        addLog("error", manualError.value);
      }
    }
  } catch (err) {
    manualError.value = "置入失败：" + ((err as Error)?.message || "未知错误");
    addLog("error", manualError.value);
  } finally {
    manualProgress.value = "";
    manualPlacing.value = false;
  }
  addLog("info", "备选区置入完成：" + (total - failed) + " 成功 / " + failed + " 失败");
};

const placeFromClipboard = async () => {
  if (manualPlacing.value) return;
  manualPlacing.value = true;
  manualProgress.value = "读取剪贴板...";
  try {
    let blob: Blob | null = null;
    let clipboardReadable = false;
    try {
      const clipboard = navigator.clipboard as any;
      if (clipboard && typeof clipboard.read === "function") {
        const items = await clipboard.read();
        clipboardReadable = true;
        for (const item of items) {
          for (const type of item.types || []) {
            if (typeof type === "string" && type.startsWith("image/")) {
              blob = await item.getType(type);
              break;
            }
          }
          if (blob) break;
        }
      }
    } catch (err) {
      addLog("warn", "面板读取剪贴板失败，改用 PS 原生粘贴: " + ((err as Error)?.message || ""));
    }

    if (blob) {
      manualProgress.value = "置入剪贴板图片...";
      const dataUrl = await blobToDataUrl(blob);
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      const reply = await awaitHost(
        "wt-place-clipboard-image",
        {
          imageBase64: base64,
          imageMimeType: blob.type || "image/png",
          imageName: "clipboard-" + Date.now() + ".png",
        },
        "wt-clipboard-place-result",
        30000,
      );
      if (reply.ok) {
        addLog("success", "已从剪贴板置入（智能对象）" + (reply.cached ? "，并已留档" : ""));
      } else {
        addLog("error", "剪贴板置入失败: " + (reply.error || "未知错误"));
      }
    } else {
      if (clipboardReadable) {
        addLog("warn", "剪贴板里没有可读取的图片，尝试 PS 原生粘贴...");
      }
      manualProgress.value = "PS 原生粘贴...";
      const reply = await awaitHost(
        "wt-place-clipboard-image",
        { mode: "native" },
        "wt-clipboard-place-result",
        30000,
      );
      if (reply.ok) {
        addLog("success", "已通过 PS 原生粘贴置入（未留档）");
      } else {
        addLog("error", "剪贴板置入失败: " + (reply.error || "未知错误"));
      }
    }
  } finally {
    manualProgress.value = "";
    manualPlacing.value = false;
  }
};

// ---- Log State ----
interface LogEntry {
  id: number;
  time: string;
  level: "info" | "warn" | "error" | "success";
  message: string;
}

let logIdCounter = 0;
const logs = ref<LogEntry[]>([]);
const logContainer = ref<HTMLElement | null>(null);
const scrollLogToBottom = () => {
  const el = logContainer.value;
  if (el) el.scrollTop = el.scrollHeight;
};
const scrollLogToTop = () => {
  const el = logContainer.value;
  if (el) el.scrollTop = 0;
};

const pad = (n: number) => n.toString().padStart(2, "0");
const getCurrentTime = () => {
  const now = new Date();
  return (
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  );
};

const addLog = (level: LogEntry["level"], message: string) => {
  logIdCounter++;
  logs.value.push({
    id: logIdCounter,
    time: getCurrentTime(),
    level,
    message,
  });
  if (logs.value.length > 50) {
    logs.value = logs.value.slice(-50);
  }
  nextTick(scrollLogToBottom);
};

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
};

const estimateBase64Size = (base64: string): number => {
  return Math.round(base64.length * 0.75);
};

// ---- Log Actions ----
const clearConfirm = ref(false);
let clearConfirmTimer: ReturnType<typeof setTimeout> | null = null;

const copyAllLogs = async () => {
  const text = logs.value
    .map((e) => `[${e.time}] ${e.message}`)
    .join("\n");
  const ok = await writeClipboardText(text);
  addLog(ok ? "success" : "error", ok ? "日志已复制到剪贴板" : "复制日志失败");
};

const clearAllLogs = () => {
  if (clearConfirm.value) {
    logs.value = [];
    clearConfirm.value = false;
    if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
    addLog("info", "日志已清空");
  } else {
    clearConfirm.value = true;
    clearConfirmTimer = setTimeout(() => {
      clearConfirm.value = false;
    }, 3000);
  }
};

// ---- Host message listener ----
const onHostMessage = (e: MessageEvent) => {
  const msg = e.data;
  if (!msg || typeof msg.type !== "string") return;

  // 先处理「请求-回执」型消息（备选区入队、逐张置入、剪贴板置入）
  if (msg.requestId && HOST_REPLY_TYPES.has(msg.type)) {
    const resolver = pendingHostReplies.get(msg.requestId);
    if (resolver) {
      resolver(msg);
      return;
    }
  }

  switch (msg.type) {
    case "wt-diagnostic": {
      // Host-side diagnostic messages — displayed directly in the panel log
      const diagLevel = (msg.level === "error" || msg.level === "warn" || msg.level === "success") ? msg.level : "info";
      addLog(diagLevel, msg.message || "");
      break;
    }
    case "wt-bridge-status": {
      // Host response to bridge launch
      if (msg.error) {
        addLog("error", "桥接启动失败: " + msg.error);
        bridgeStarting.value = false;
        bridgeStartError.value = "启动失败：" + msg.error;
      } else if (msg.connected === "connected") {
        addLog("success", "桥接已由宿主确认连接");
      }
      break;
    }
    case "wt-panel-visibility": {
      panelVisible.value = msg.visible !== false;
      if (panelVisible.value) {
        void postPsPresence();
        addLog("info", "面板已显示");
      } else {
        addLog("info", "面板已隐藏，暂停向桥接报到");
      }
      break;
    }
    case "wt-usage-status": {
      usageLoaded.value = true;
      if (msg.accepted) {
        usageAccepted.value = true;
      } else {
        // 旧版本可能只存在 localStorage：迁移一次
        let local = false;
        try { local = localStorage.getItem(USAGE_ACCEPT_KEY) === "1"; } catch {}
        if (local) {
          usageAccepted.value = true;
          postToHost({ type: "wt-usage-accept" });
        }
      }
      break;
    }
    case "wt-usage-accepted": {
      if (msg.ok === false) addLog("warn", "使用声明同意状态写入失败，下次可能再提示一次");
      break;
    }

    case "wt-launch-bridge-result": {
      // 宿主回报启动结果：失败时立刻显示真实原因，不再干等 20 秒超时
      const result = (msg.result || {}) as any;
      if (result.ok) {
        // 启动器已执行 = 用户处理过权限窗，停止"看不到弹窗"的提示
        launchAccepted = true;
        // 只有还在等待时才写这条；已经连上后到达的旧结果不再刷屏
        if (bridgeStarting.value && !bridgeConnected.value) {
          addLog("info", "权限已通过，正在等待桥接响应...");
        }
        break;
      }
      // 用户已经停止/已连上时，旧的结果直接丢弃，避免"重启成功了又冒上一次的失败"
      if (!bridgeStarting.value) break;
      if (!startupCompleted.value) {
        const startupReason = result.error || msg.error || "未知原因";
        clearStartupTimers();
        bridgeStarting.value = false;
        addLog("error", "桥接启动失败：" + startupReason);
        void handleStartupLaunchFailure(startupReason);
        break;
      }
      if (bridgeStartTimer) { clearTimeout(bridgeStartTimer); bridgeStartTimer = null; }
      bridgeStarting.value = false;
      bridgeWaitHint.value = "";
      if (waitPermissionTimer) { clearTimeout(waitPermissionTimer); waitPermissionTimer = null; }
      const reason = result.error || msg.error || "未知原因";
      // 面向用户的固定措辞：先查后台权限窗，再去设置里停止/启动
      bridgeStartError.value =
        "启动桥接失败：权限窗可能被关闭了。请到「设置」里点「启动桥接」重试。";
      addLog("error", "桥接启动失败：" + reason);
      break;
    }
    case "wt-bridge-health": {
      // Host response to health check request
      if (msg.connected) {
        bridgeConnected.value = true;
        bridgeStarting.value = false;
      }
      break;
    }
    case "wt-selection-image": {
      clearSelWarning();
      const dataUrl = String(msg.dataUrl || "");
      const errMsg = msg.error || "";
      if (errMsg) {
        addLog("error", "选区导出失败: " + errMsg);
        return;
      }
      if (!dataUrl) {
        addLog("warn", "选区导出结果为空（可能没有选区且文档为空，或无打开文档）");
        return;
      }
      imagePlaceholderSrc.value = dataUrl;
      imagePlaceholderName.value = String(msg.fileName || "选区-" + Date.now() + ".png");
      imagePlaceholderWidth.value = Number(msg.width) || 0;
      imagePlaceholderHeight.value = Number(msg.height) || 0;
      hasImage.value = true;
      const dimStr = (Number(msg.width) || 0) + "x" + (Number(msg.height) || 0);
      const sizeMB = String(msg.exportSizeMB || "?");
      addLog("success", "已获取选区图片 (" + dimStr + ", " + sizeMB + " MB)"
        + (msg.autoCompressed ? "（因体积过大已自动压缩）" : ""));
      if (msg.oversize) {
        addLog("warn", "图片压缩后仍超过体积上限，发送可能失败");
      }
      if (msg.cachePath) {
        addLog("info", "PS 发出缓存目录: " + msg.cachePath);
      }
      break;
    }
    case "wt-receive-complete": {
      // Host confirms image was placed in PS
      if (msg.ok === false) {
        if (msg.skipped) {
          // 并发被跳过：不是失败，不冒红字
          addLog("warn", "已跳过一张：" + (msg.error || "上一张还在置入"));
        } else {
          addLog("error", "图片置入失败: " + (msg.imageName || "") + " / " + (msg.error || "未知错误"));
        }
      } else {
        addLog("success", "图片已置入文档: " + (msg.imageName || ""));
      }
      break;
    }
    case "wt-cache-stats": {
      const stats = msg.stats || {};
      for (const key of ["psOut", "webIn", "external"] as CacheCategory[]) {
        const value = stats[key];
        if (value) {
          cacheStats.value[key] = {
            count: Number(value.count || 0),
            totalSizeMB: String(value.totalSizeMB || "0.00"),
            path: String(value.path || ""),
          };
        }
      }
      break;
    }
    case "wt-cache-cleared": {
      const deleted = Number(msg.deleted || 0);
      const failure = Number(msg.failure || 0);
      addLog(failure > 0 ? "warn" : "success",
        "缓存已清空（" + cacheCategoryLabel(msg.category) + "）：删除 " + deleted + " 个"
        + (failure > 0 ? "，失败 " + failure + " 个" : ""));
      break;
    }
    case "wt-cache-all-cleared": {
      const deleted = Number(msg.deleted || 0);
      const failure = Number(msg.failure || 0);
      cacheClearAllRunning.value = false;
      cacheClearAllVisible.value = false;
      receiveHistory.value = [];
      currentHistoryIdx.value = -1;
      liveReceivedImage.value = null;
      hasReceivedImage.value = false;
      receivePreviewOpen.value = false;
      sendPreviewOpen.value = false;
      receivedImageSrc.value = "";
      receivedImageName.value = "";
      receivedImageSize.value = "";
      addLog(failure > 0 ? "warn" : "success",
        "全部缓存已清空：删除 " + deleted + " 个"
        + (failure > 0 ? "，失败 " + failure + " 个" : ""));
      requestCacheStats();
      break;
    }
    case "wt-cache-root-result": {
      if (msg.ok) addLog("info", "已打开缓存根目录: " + (msg.path || ""));
      else addLog("error", "打开缓存根目录失败: " + (msg.error || "未知错误"));
      break;
    }
    case "wt-cache-folder-result": {
      if (msg.ok) {
        addLog("info", "已打开缓存文件夹（" + cacheCategoryLabel(msg.category) + "）: " + (msg.path || ""));
      } else {
        addLog("error", "打开缓存文件夹失败: " + (msg.error || "未知错误"));
      }
      break;
    }
  }
};

// ---- Computed ----
const bridgeStatusText = computed(() => {
  if (bridgeStarting.value && !bridgeConnected.value) return "启动中...";
  if (bridgeConnected.value) return "已连接";
  return "未启动";
});

const bridgeStatusDot = computed(() => {
  if (bridgeStarting.value && !bridgeConnected.value) return "#f0c040";
  if (bridgeConnected.value) return "#40c040";
  return "#e04040";
});

const captureStatusText = computed(() => {
  return hasReceivedImage.value ? "已收到图片" : "等待接收";
});

const captureStatusDot = computed(() => {
  return hasReceivedImage.value ? "#40c040" : "#808080";
});

// Clear selection warning when data changes
watch(hasImage, () => {
  if (selConfirmPending.value) clearSelWarning();
});

// ---- Lifecycle ----
// 面板常驻显示的版本号（与 uxp.config.ts / 日志保持一致）
const APP_VERSION = "1.15.84";
let versionLogged = false;
const logVersionOnce = () => {
  if (versionLogged) return;
  versionLogged = true;
  addLog("info", "Web Transporter PS 面板 v" + APP_VERSION);
};

// ---- 启动服务：bootstrap 状态机 ----
const isValidBridgePort = (value: unknown): boolean =>
  BRIDGE_PORT_CANDIDATES.includes(Number(value) as any);

const clearStartupTimers = () => {
  if (startupPollTimer) { clearInterval(startupPollTimer); startupPollTimer = null; }
  if (startupHelpTimer) { clearTimeout(startupHelpTimer); startupHelpTimer = null; }
  if (startupTimeoutTimer) { clearTimeout(startupTimeoutTimer); startupTimeoutTimer = null; }
};

const loadBridgePortFromHost = async (): Promise<void> => {
  try {
    const res = await awaitHost("wt-get-bridge-port", {}, "wt-bridge-port-result", 1500);
    if (res && res.ok !== false && isValidBridgePort(res.port)) {
      bridgePort.value = Number(res.port);
    }
  } catch { /* keep current port */ }
};

const probeStartupHealth = async (): Promise<
  { state: "ok" | "mismatch" | "none"; data?: any }
> => {
  try {
    const res = await fetch(getBridgeUrl() + "/api/health", {
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return { state: "none" };
    const data = await res.json().catch(() => ({}));
    if (!data || data.ok !== true || data.app !== "web-transporter") return { state: "none" };
    if (data.protocol !== BRIDGE_PROTOCOL_VERSION || (data.version && data.version !== APP_VERSION)) {
      return { state: "mismatch", data };
    }
    return { state: "ok", data };
  } catch {
    return { state: "none" };
  }
};

const completeStartup = (data: any) => {
  if (startupCompleted.value) return;
  startupCompleted.value = true;
  clearStartupTimers();
  bridgeConnected.value = true;
  bridgeStarting.value = false;
  bridgeStartError.value = "";
  bridgeWaitHint.value = "";
  portConflict.value = "";
  bridgeConnectedAt = Date.now();
  addLog(
    "success",
    "桥接已连接 (端口 " + (data?.port || bridgePort.value) + "，模式 " + (data?.mode === "lan" ? "局域网" : "本机") + ")",
  );
  logVersionOnce();
  void loadConnectionInfo();
};

const classifyStartupFailure = async (): Promise<"node_missing" | "component_missing" | ""> => {
  try {
    const res = await awaitHost("wt-run-bridge-diagnostics", {}, "wt-bridge-diagnostics-result", 8000);
    const checks = Array.isArray(res?.result?.checks) ? res.result.checks : [];
    const isError = (id: string) => checks.some((c: any) => c.id === id && c.status === "error");
    if (isError("node")) return "node_missing";
    if (["bundle", "bridgeDir", "launcher", "server"].some(isError)) return "component_missing";
  } catch { /* fall through */ }
  return "";
};

const handleStartupLaunchFailure = async (_reason: string) => {
  const attemptAt = startupAttempt;
  const classified = await classifyStartupFailure();
  if (startupCompleted.value || attemptAt !== startupAttempt) return;
  clearStartupTimers();
  bridgeStarting.value = false;
  if (classified) {
    startupPhase.value = classified;
  } else {
    startupErrorText.value = "启动没有完成，请再次点击重新启动服务";
    startupPhase.value = "error";
  }
};

const startupPollHealth = async () => {
  if (startupCompleted.value || startupPollBusy) return;
  startupPollBusy = true;
  try {
    const result = await probeStartupHealth();
    if (startupCompleted.value) return;
    if (result.state === "ok") {
      completeStartup(result.data);
    } else if (result.state === "mismatch") {
      clearStartupTimers();
      bridgeStarting.value = false;
      startupPhase.value = "version_mismatch";
    }
  } finally {
    startupPollBusy = false;
  }
};

const onStartupTimeout = (attemptAt: number) => {
  if (attemptAt !== startupAttempt || startupCompleted.value) return;
  if (startupPhase.value !== "starting") return;
  // 15 秒时先恢复重试按钮；具体缺 Node / 组件不完整的提示可以稍后再补上。
  startupPhase.value = "timeout";
  bridgeStarting.value = false;
  void classifyStartupFailure().then((classified) => {
    if (!classified || startupCompleted.value || attemptAt !== startupAttempt) return;
    clearStartupTimers();
    bridgeStarting.value = false;
    startupPhase.value = classified;
  });
};

const startupStartService = async () => {
  const attemptAt = ++startupAttempt;
  clearStartupTimers();
  startupPhase.value = "starting";
  startupHelpVisible.value = false;
  startupHelpKind.value = "";
  startupSwitchBusy.value = false;
  startupErrorText.value = "";
  bridgeStartError.value = "";
  bridgeWaitHint.value = "";
  bridgeStarting.value = true;
  portConflict.value = "";
  bridgeConnected.value = false;

  await loadBridgePortFromHost();
  if (attemptAt !== startupAttempt) return;

  const pre = await probeStartupHealth();
  if (attemptAt !== startupAttempt) return;
  if (pre.state === "ok") { completeStartup(pre.data); return; }
  if (pre.state === "mismatch") {
    clearStartupTimers();
    bridgeStarting.value = false;
    startupPhase.value = "version_mismatch";
    return;
  }

  const conflict = await detectPortConflict();
  if (attemptAt !== startupAttempt) return;
  if (conflict) {
    portConflict.value = conflict;
    bridgeStarting.value = false;
    startupPhase.value = "port_conflict";
    return;
  }

  // 启动服务页自己的健康轮询；完整面板的轮询等进入面板后才启动。
  startupPollTimer = setInterval(() => { void startupPollHealth(); }, 800);
  postToHost({ type: "wt-launch-bridge" });
  startupHelpTimer = setTimeout(() => {
    if (!startupCompleted.value) startupHelpVisible.value = true;
  }, 8000);
  startupTimeoutTimer = setTimeout(() => { void onStartupTimeout(attemptAt); }, 15000);
};

const startupRetry = () => {
  if (startupSwitchBusy.value) return;
  void startupStartService();
};

const probeCandidatePort = async (port: number): Promise<"free" | "ours" | "other"> => {
  const base = "http://127.0.0.1:" + port;
  try {
    const res = await fetch(base + "/api/health", { cache: "no-store", signal: AbortSignal.timeout(1200) });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data && data.app === "web-transporter") return "ours";
      return "other";
    }
    return "other";
  } catch {
    try {
      await fetch(base + "/", { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(800) });
      return "other";
    } catch {
      return "free";
    }
  }
};

const startupSwitchPort = async () => {
  if (startupSwitchBusy.value) return;
  startupSwitchBusy.value = true;
  try {
    const candidates = BRIDGE_PORT_CANDIDATES.filter((p) => p !== bridgePort.value);
    let chosen = 0;
    for (const candidate of candidates) {
      const status = await probeCandidatePort(candidate);
      if (status === "free" || status === "ours") { chosen = candidate; break; }
    }
    if (!chosen) {
      startupErrorText.value = "没有可用的备用端口";
      return;
    }
    const res = await awaitHost("wt-set-bridge-port", { port: chosen }, "wt-set-bridge-port-result", 2500);
    if (!res || res.ok === false) {
      startupErrorText.value = "切换端口没有成功，请再试一次";
      return;
    }
    bridgePort.value = chosen;
    portConflict.value = "";
    bridgeStartError.value = "";
    startupErrorText.value = "";
    startupPhase.value = "switched";
  } finally {
    startupSwitchBusy.value = false;
  }
};

const startupOpenUrl = (url: string) => {
  postToHost({ type: "wt-open-url", url });
};

const startupRestartVersionMismatch = async () => {
  try {
    await fetch(getBridgeUrl() + "/api/shutdown", {
      method: "POST",
      signal: AbortSignal.timeout(2000),
    });
  } catch { /* old service may already be gone */ }
  await sleep(500);
  await startupStartService();
};

const startupToggleHelp = (kind: "popup" | "port" | "permission") => {
  startupHelpKind.value = startupHelpKind.value === kind ? "" : kind;
};

let panelRuntimeStarted = false;
const startPanelRuntime = () => {
  if (panelRuntimeStarted || !fullPanelVisible.value) return;
  panelRuntimeStarted = true;
  startPolling();
  requestCacheStats();
  loadConnectionInfo();
  peersTimer = setInterval(pollPeers, 5000);
  // 常驻端口身份探测：即使桥接没启动，也能发现当前端口被别的程序占用
  portProbeTimer = setInterval(async () => {
    if (bridgeConnected.value) return;
    const occupied = await detectPortConflict();
    if (occupied) {
      if (portConflict.value !== occupied) {
        portConflict.value = occupied;
        bridgeWaitHint.value = "";
        addLog("error", occupied + "。已停止连接，避免把图片发给别的程序；请关闭占用该端口的程序或改用其他端口。");
      }
    } else if (portConflict.value) {
      portConflict.value = "";
    }
  }, 4000);
  postPsPresence();
  presenceTimer = setInterval(postPsPresence, 5000);
};

watch(fullPanelVisible, (visible) => {
  if (visible) startPanelRuntime();
});

onMounted(() => {
  addLog("info", "面板已加载");
  // 延迟到日志容器挂载后再写，避免"桥接已存在"时版本行丢失
  window.setTimeout(logVersionOnce, 0);
  // Force a layout/paint cycle: docked WebView2 can initially show a black lower half.
  const forcePanelRepaint = () => { try { window.dispatchEvent(new Event("resize")); } catch {} };
  window.setTimeout(forcePanelRepaint, 50);
  window.setTimeout(forcePanelRepaint, 350);
  // Listen for host messages (RPC responses + diagnostics)
  window.addEventListener("message", onHostMessage);
  // 面板内大图的键盘快捷键（只有 WebView 聚焦时才会收到事件）
  window.addEventListener("keydown", onPreviewKeydown);
  // 监听器就绪后再查询同意状态，避免回复丢失
  postToHost({ type: "wt-usage-get" });
  window.setTimeout(() => { usageLoaded.value = true; }, 1500);
  // 按钮按下反馈（:active 之外的短动画，避免快速点击看不到）
  document.addEventListener("pointerdown", flashPressedButton, true);
  // 面板从后台恢复时立刻刷新一次状态，避免显示过期的“未启动”
  const onPanelVisible = () => {
    if (document.visibilityState === "visible") {
      void checkBridgeHealth();
      // 面板重新可见时立刻补一次签到，网页端不用等下一轮
      void postPsPresence();
    }
  };
  document.addEventListener("visibilitychange", onPanelVisible);
  window.addEventListener("focus", onPanelVisible);
  // 只有点击宿主面板的「启动服务」后才会创建本 WebView。进入后直接进入启动服务页，
  // 由它负责权限提示、超时重试与健康检查；完整面板的轮询等真正进入面板后才启动。
  void startupStartService();
});

onBeforeUnmount(() => {
  stopPolling();
  if (autoStartTimer) { clearTimeout(autoStartTimer); autoStartTimer = null; }
  if (bridgeStartTimer) { clearTimeout(bridgeStartTimer); bridgeStartTimer = null; }
  if (waitPermissionTimer) { clearTimeout(waitPermissionTimer); waitPermissionTimer = null; }
  if (largeImageResolver) resolveLargeImage(false);
  if (peersTimer) { clearInterval(peersTimer); peersTimer = null; }
  if (portProbeTimer) { clearInterval(portProbeTimer); portProbeTimer = null; }
  if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
  clearStartupTimers();
  window.removeEventListener("message", onHostMessage);
  window.removeEventListener("keydown", onPreviewKeydown);
  document.removeEventListener("pointerdown", flashPressedButton, true);
  document.removeEventListener("visibilitychange", onPanelVisible);
  window.removeEventListener("focus", onPanelVisible);
});
</script>

<template>
  <!-- 启动服务：完整面板之前只显示这一步需要的内容 -->
  <div v-if="!startupCompleted || !usageLoaded" class="startup-root">
    <div class="startup-content">
      <template v-if="startupPhase === 'starting'">
        <button class="startup-btn startup-btn-disabled" type="button" disabled>
          <span class="startup-spinner"></span>服务启动中…
        </button>
        <div class="startup-warn">
          <div>请留意弹窗</div>
          <div>点击「允许」或「运行」</div>
        </div>
        <button v-if="startupHelpVisible" class="startup-link" type="button" @click="startupToggleHelp('popup')">没有看到弹窗？</button>
        <div v-if="startupHelpKind === 'popup'" class="startup-help">
          <div>1. 点任务栏里的 Photoshop 图标，看看是否藏着权限窗口。</div>
          <div>2. 或按 Alt+Tab 查找「安全警告」窗口。</div>
          <div>3. 如果刚才点了取消，请点「重新启动服务」。</div>
        </div>
      </template>

      <template v-else-if="startupPhase === 'timeout'">
        <button class="startup-btn" type="button" @click="startupRetry">重新启动服务</button>
        <div class="startup-warn">
          <div>服务还没有启动</div>
          <div>请重新点击启动服务</div>
          <div>并在随后出现的提示中点击「允许」或「运行」</div>
        </div>
        <div class="startup-links">
          <button class="startup-link" type="button" @click="startupToggleHelp('popup')">没有看到弹窗？</button>
          <button class="startup-link" type="button" @click="runBridgeDiagnostics">还是不行？查看排查</button>
        </div>
        <div v-if="startupHelpKind === 'popup'" class="startup-help">
          <div>1. 点任务栏里的 Photoshop 图标，看看是否藏着权限窗口。</div>
          <div>2. 或按 Alt+Tab 查找「安全警告」窗口。</div>
          <div>3. 如果刚才点了取消，请点「重新启动服务」。</div>
        </div>
      </template>

      <template v-else-if="startupPhase === 'port_conflict'">
        <div class="startup-error">{{ startupErrorText || "端口被其他程序占用" }}</div>
        <button class="startup-btn" type="button" :disabled="startupSwitchBusy" @click="startupSwitchPort">
          {{ startupSwitchBusy ? "切换中…" : "切换端口" }}
        </button>
        <div class="startup-links">
          <button class="startup-link" type="button" @click="startupRetry">重新检测</button>
          <button class="startup-link" type="button" @click="startupToggleHelp('port')">查看处理方法</button>
        </div>
        <div v-if="startupHelpKind === 'port'" class="startup-help">
          关闭其他正在使用此端口的程序，然后点「重新检测」。
        </div>
      </template>

      <template v-else-if="startupPhase === 'switched'">
        <button class="startup-btn" type="button" @click="startupRetry">启动服务</button>
        <div class="startup-hint">请点击按钮。</div>
      </template>

      <template v-else-if="startupPhase === 'node_missing'">
        <button class="startup-btn" type="button" @click="startupOpenUrl('https://nodejs.org/en/download')">
          打开 Node.js 下载页
        </button>
        <div class="startup-links">
          <button class="startup-link" type="button" @click="startupRetry">我已安装，重新检测</button>
        </div>
        <div class="startup-error">请安装 Node.js LTS 后重试</div>
      </template>

      <template v-else-if="startupPhase === 'component_missing'">
        <button class="startup-btn" type="button" @click="startupOpenUrl('https://github.com/SaintSelena/PS-to-Web-Transporter/releases/latest')">
          重新下载安装包
        </button>
        <div class="startup-links">
          <button class="startup-link" type="button" @click="startupRetry">重新检测</button>
        </div>
        <div class="startup-error">请重新下载安装包，解压后覆盖安装</div>
      </template>

      <template v-else-if="startupPhase === 'version_mismatch'">
        <button class="startup-btn" type="button" @click="startupRestartVersionMismatch">重新启动服务</button>
        <div class="startup-links">
          <button class="startup-link" type="button" @click="runBridgeDiagnostics">查看排查</button>
        </div>
        <div class="startup-error">检测到不同版本的服务，请重新启动服务</div>
      </template>

      <template v-else>
        <button class="startup-btn" type="button" @click="startupRetry">重新启动服务</button>
        <div class="startup-links">
          <button class="startup-link" type="button" @click="runBridgeDiagnostics">查看排查</button>
          <button class="startup-link" type="button" @click="startupToggleHelp('permission')">为什么需要这个权限？</button>
        </div>
        <div class="startup-error">{{ startupErrorText || "启动没有完成" }}</div>
        <div v-if="startupHelpKind === 'permission'" class="startup-help">
          Windows / Photoshop 需要你确认后，插件才能启动本地传图服务。
        </div>
      </template>
    </div>

    <div v-if="diagVisible" class="modal-backdrop">
      <div class="modal-card diag-modal">
        <div class="modal-title">排查结果</div>
        <div class="modal-body diag-modal-body">
          <div v-if="diagRunning" class="hint-text">正在排查...</div>
          <div v-else>
            <div v-if="diagError" class="conn-error">{{ diagError }}</div>
            <div v-for="check in diagChecks" :key="check.id" class="diag-item" :class="'diag-' + check.status">
              <span class="diag-status">{{ check.status === 'ok' ? '✓' : check.status === 'error' ? '✕' : check.status === 'warn' ? '!' : 'i' }}</span>
              <div class="diag-text">
                <div class="diag-label">{{ check.label }}</div>
                <div class="diag-detail">{{ check.detail }}</div>
              </div>
            </div>
          </div>
        </div>
        <div class="button-row modal-actions">
          <button class="btn" :disabled="diagRunning" @click="runBridgeDiagnostics">重新排查</button>
          <button class="btn" :disabled="!diagChecks.length" @click="copyDiagnostics">复制结果</button>
          <button class="btn" @click="closeDiagnostics">关闭</button>
        </div>
      </div>
    </div>
  </div>

  <!-- 服务启动成功后、进入完整面板之前：同意使用声明 -->
  <div v-else-if="!usageAccepted" class="usage-gate">
    <div class="usage-gate-card">
      <div class="usage-gate-title">{{ USAGE_STATEMENT_TITLE }}</div>
      <div class="usage-gate-version">版本 {{ USAGE_STATEMENT_VERSION }}</div>
      <div class="usage-gate-body">{{ USAGE_STATEMENT_TEXT }}</div>
      <label class="usage-consent-line">
        <input v-model="usageChecked" type="checkbox" />
        <span>{{ USAGE_CONSENT_LABEL }}</span>
      </label>
      <button class="btn btn-primary usage-gate-btn" :disabled="!usageChecked" @click="acceptUsage">
        同意并开始使用
      </button>
    </div>
  </div>

  <div v-else class="panel-root" :class="{ 'simple-mode': simpleMode, 'bridge-offline': !bridgeConnected }">

    <div class="top-toolbar">
      <button class="btn btn-sm" @click="toggleSimpleView">
        {{ simpleMode ? "说明视图" : "简洁视图" }}
      </button>
      <button class="btn btn-sm" @click="toggleAllSections">
        {{ allSectionsCollapsed ? "展开全部" : "折叠全部" }}
      </button>
    </div>

    <!-- Section 1: Bridge Service -->
    <div class="section section-bridge">
      <div class="section-header" data-section-key="bridge" @dblclick="onSectionHeaderDblClick">
        <div class="section-heading">
          <button
            class="section-toggle"
            :class="{ collapsed: sectionCollapsed.bridge }"
            :aria-label="sectionCollapsed.bridge ? '展开状态' : '折叠状态'"
            @click="toggleSection('bridge')"
          ><span class="section-chevron"></span></button>
          <span class="section-title">状态</span>
        </div>
        <span v-if="sectionCollapsed.bridge" class="status-compact" :class="'tone-' + compactStatus.tone">
          {{ compactStatus.text }}
        </span>
      </div>
      <div v-show="!sectionCollapsed.bridge" class="section-body">
        <div class="status-version">v{{ APP_VERSION }}</div>
        <div class="status-conclusion" :class="'tone-' + statusConclusion.tone">
          <span class="status-led"></span>
          <span>{{ statusConclusion.text }}</span>
        </div>
        <div class="status-facts">
          <div class="status-fact">
            <span class="fact-key">桥接服务</span>
            <span class="fact-value" :class="'tone-' + statusBridge.tone">{{ statusBridge.text }}</span>
          </div>
          <div class="status-fact status-fact-actions">
            <span class="fact-key"></span>
            <div class="status-inline-actions" role="group" aria-label="桥接服务操作">
              <button
                class="btn btn-primary"
                :disabled="bridgeStarting || bridgeConnected"
                @click="startBridge()"
              >
                {{ bridgeStarting ? "启动中..." : bridgeConnected ? "已连接" : "启动桥接" }}
              </button>
              <button
                class="btn btn-danger"
                :disabled="!bridgeConnected && !bridgeStarting"
                @click="stopBridge"
              >
                停止桥接
              </button>
            </div>
          </div>
          <div class="status-fact">
            <span class="fact-key">网页端</span>
            <span class="fact-value" :class="'tone-' + statusPeer.tone">{{ statusPeer.text }}</span>
          </div>
          <div class="status-fact">
            <span class="fact-key">链路</span>
            <span class="fact-value">{{ statusLink }}</span>
          </div>
          <div class="status-fact status-fact-actions">
            <span class="fact-key"></span>
            <div class="status-inline-actions" role="group" aria-label="链路选择">
              <button
                class="btn btn-sm"
                :class="{ 'btn-mode-active': bridgeMode === 'local' }"
                :disabled="modeSwitching || !bridgeConnected || bridgeMode === 'local'"
                @pointerdown.left="setBridgeMode('local')"
                @click="setBridgeMode('local')"
              >本机</button>
              <button
                class="btn btn-sm"
                :class="{ 'btn-mode-active': bridgeMode === 'lan' }"
                :disabled="modeSwitching || !bridgeConnected || bridgeMode === 'lan'"
                @pointerdown.left="setBridgeMode('lan')"
                @click="setBridgeMode('lan')"
              >局域网</button>
            </div>
          </div>
          <div v-if="lanPairingVisible" class="status-fact status-fact-conn">
            <span class="fact-key"></span>
          <div id="status-pairing-slot">
  <div v-if="lanPairingVisible" class="conn-box">
            <template v-if="modeSwitchError">
              <div class="conn-error">
                {{ modeSwitchError }}（当前仍为{{ bridgeMode === 'lan' ? '局域网' : '本机' }}模式）
              </div>
              <div class="button-row conn-recovery">
                <button
                  v-if="!bridgeConnected"
                  class="btn btn-primary btn-sm"
                  :disabled="bridgeStarting"
                  @click="startBridge()"
                >{{ bridgeStarting ? "启动中..." : "启动桥接" }}</button>
                <button
                  v-if="bridgeConnected && modeSwitchTarget"
                  class="btn btn-sm"
                  @click="retryModeSwitch"
                >重试{{ modeSwitchTarget === 'lan' ? '切换到局域网' : '切回本机' }}</button>
                <button
                  v-if="bridgeConnected"
                  class="btn btn-sm"
                  @click="resyncMode"
                >重新检测</button>
              </div>
            </template>
            <div v-else-if="modeSwitching" class="hint-text">正在切换并重启桥接...</div>
            <template v-else>
              <div class="conn-handshake-note annotation">
                将下面的地址和令牌填入浏览器端油猴脚本的「主机连接」区域，完成双端握手；握手成功后才能互访。
              </div>
              <div class="conn-toolbar">
                <button class="btn btn-sm" @click="copyOneClick">一键复制连接串</button>
              </div>
              <div class="conn-row">
                <span class="conn-label">地址</span>
                <code class="conn-value">{{ primaryLanUrl || '未检测到局域网地址' }}</code>
                <button class="btn btn-sm" @click="copyAddress">复制地址</button>
              </div>
              <div class="conn-row">
                <span class="conn-label">令牌</span>
                <code class="conn-value token-value">
                  {{ tokenVisible ? (bridgeToken || '未获取到令牌') : '••••••••' }}
                </code>
                <span class="conn-actions">
                  <button
                    class="btn btn-sm icon-btn"
                    :title="tokenVisible ? '隐藏令牌' : '显示令牌'"
                    @click="toggleTokenVisible"
                  >
                    <svg v-if="tokenVisible" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                    <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
                      <circle cx="12" cy="12" r="3" />
                      <line x1="3" y1="3" x2="21" y2="21" />
                    </svg>
                  </button>
                  <button class="btn btn-sm" @click="copyToken">复制令牌</button>
                </span>
              </div>
              <div class="conn-row conn-row-action">
                <span class="conn-label"></span>
                <span class="conn-value"></span>
                <button class="btn btn-sm" :disabled="probeRunning" @click="runProbe">
                  {{ probeRunning ? '自检中...' : '链路自检' }}
                </button>
              </div>
              <div class="conn-tip annotation">
                <b>一键方式：</b>点「一键复制连接串」→ B 面板点「一键粘贴连接串」。<br>
                <b>分填方式：</b>地址贴第一行，令牌贴第二行。
              </div>
              <div class="status-row">
                <span class="status-label">对端：</span>
                <span v-if="onlinePeer" class="status-value">
                  {{ onlinePeer.hostname || onlinePeer.ip }} / {{ onlinePeer.ip }} /
                  {{ Math.max(0, Math.round(onlinePeer.lastSeenMs / 1000)) }} 秒前
                </span>
                <span v-else class="status-value dim">暂无在线设备</span>
              </div>
            </template>
          </div>
          </div>
          </div>
        </div>
        <div v-if="portConflict" class="bridge-inline-warning">
          <span>{{ portConflict }}。已停止连接，避免把图片发给别的程序；请关闭占用该端口的程序，或改用其他端口。</span>
        </div>
        <div v-if="bridgeWaitHint" class="bridge-wait-hint">
          <span class="bridge-wait-text">{{ bridgeWaitHint }}</span>
          <button class="btn btn-sm" @click="scrollToSettings">去设置</button>
        </div>
        <div v-if="bridgeStartError" class="bridge-inline-warning with-jump">
          <span class="bridge-warning-text">{{ bridgeStartError }}</span>
          <button class="btn btn-sm" @click="scrollToSettings">去设置</button>
        </div>
        <div class="hint-text bridge-permission-hint annotation">
          桥接启动时 Photoshop 会弹出权限确认，请点「允许」。若看不到弹窗：点「停止桥接」，再点「启动桥接」，权限窗会重新弹出。
        </div>
        <div class="hint-text bridge-purpose-hint annotation">
          桥接服务用于在网页和 Photoshop 之间传递选区、图片和任务。
        </div>
        <div v-if="!bridgeConnected" class="hint-text bridge-start-hint">
          启动桥接后，「发送到网页」「从网页接收」才会启用；手动置入与导出快照不依赖桥接。
        </div></div>
    </div>

    <!-- Section 2: Preparation Area (Send to Web) -->
    <div class="section section-prep">
      <div class="section-header" data-section-key="prep" @dblclick="onSectionHeaderDblClick">
        <div class="section-heading">
          <button
            class="section-toggle"
            :class="{ collapsed: sectionCollapsed.prep }"
            :aria-label="sectionCollapsed.prep ? '展开预备区' : '折叠预备区'"
            @click="toggleSection('prep')"
          ><span class="section-chevron"></span></button>
          <span class="section-title">发送到网页</span>
        </div>
      </div>
      <div v-show="!sectionCollapsed.prep" class="section-body prep-body">
        <div v-if="hasImage" class="send-preview-wrap">
          <div class="image-preview-area">
            <img
              :src="imagePlaceholderSrc"
              alt="捕获预览"
              class="image-preview"
              title="点击查看大图"
              @click="openSendPreview"
            />
            <button class="image-clear-btn" @click="clearImage" title="清除图像">✕</button>
          </div>
          <div class="preview-hint">{{ imagePlaceholderName || "选区图片" }} · 点击预览图查看大图</div>
        </div>
        <div v-else class="hint-text">尚无捕获图片</div>

        <div class="button-row send-action-row">
          <button
            class="btn btn-primary"
            :disabled="oneClickSending"
            @click="exportAndSend"
          >
            {{ oneClickSending ? "处理中..." : selConfirmPending ? "再次点击确认捕获并发送" : "捕获并发送" }}
          </button>
        </div>
        <div class="capture-mode-row" role="radiogroup" aria-label="捕获范围">
          <label class="capture-mode-option">
            <input
              v-model="captureLayerMode"
              type="radio"
              name="wt-capture-layer-mode"
              value="current"
              :disabled="oneClickSending"
            />
            <span>当前图层</span>
          </label>
          <label class="capture-mode-option">
            <input
              v-model="captureLayerMode"
              type="radio"
              name="wt-capture-layer-mode"
              value="merged"
              :disabled="oneClickSending"
            />
            <span>合并图层</span>
          </label>
        </div>
        <div v-if="selWarning" class="send-warning">{{ selWarning }}</div>

        <div class="temp-info">
          <span class="field-value dim">
            PS 发出缓存：{{ cacheStats.psOut.count }} 张 / {{ cacheStats.psOut.totalSizeMB }} MB
          </span>
        </div>
      </div>
    </div>

    <!-- Section 4: Manual placement (moved below receive) -->
    <div v-if="manualPanelEnabled" class="section section-manual">
      <div class="section-header" data-section-key="manual" @dblclick="onSectionHeaderDblClick">
        <div class="section-heading">
          <button
            class="section-toggle"
            :class="{ collapsed: sectionCollapsed.manual }"
            :aria-label="sectionCollapsed.manual ? '展开手动置入' : '折叠手动置入'"
            @click="toggleSection('manual')"
          ><span class="section-chevron"></span></button>
          <span class="section-title">手动置入</span>
        </div>
      </div>
      <div v-show="!sectionCollapsed.manual" class="section-body">
        <div
          class="drop-zone"
          :class="{ 'drop-zone-hover': dropHover }"
          tabindex="0"
          title="拖动图片到这里，或双击选择文件"
          @dragover.prevent="dropHover = true"
          @dragleave.prevent="dropHover = false"
          @drop.prevent="handleManualDrop"
          @dblclick.prevent="openManualFilePicker"
        >
          {{ dropHover ? "松开即可加入备选区" : manualPicking ? "正在打开文件选择器..." : "把图片拖到这里，或双击选择文件（可多张）" }}
        </div>

        <div v-if="manualItems.length" class="thumb-grid">
          <div v-for="item in manualItems" :key="item.id" class="thumb-item" :title="item.name">
            <img :src="item.thumb" :alt="item.name" class="thumb-img" />
            <button class="thumb-remove" @click="removeManualItem(item.id)" title="移除">✕</button>
          </div>
        </div>
        <div v-else class="hint-text">备选区为空。支持 png / jpg / webp / bmp / gif（暂不支持 PSD）。</div>

        <div class="button-row manual-action-stack">
          <button
            class="btn btn-primary"
            :disabled="manualPlacing || manualItems.length === 0"
            @click="placeManualQueue"
          >
            {{ manualPlacing && manualProgress ? manualProgress : "置入文档 (" + manualItems.length + ")" }}
          </button>
        </div>

        <div v-if="manualError" class="manual-error">{{ manualError }}</div>

        <div class="temp-info">
          <span class="field-value dim">
            外部缓存：{{ cacheStats.external.count }} 张 / {{ cacheStats.external.totalSizeMB }} MB
          </span>
        </div>
      </div>
    </div>

    <!-- Section 3: Receive from Web -->
    <div class="section section-receive">
      <div class="section-header" data-section-key="receive" @dblclick="onSectionHeaderDblClick">
        <div class="section-heading">
          <button
            class="section-toggle"
            :class="{ collapsed: sectionCollapsed.receive }"
            :aria-label="sectionCollapsed.receive ? '展开从网页接收' : '折叠从网页接收'"
            @click="toggleSection('receive')"
          ><span class="section-chevron"></span></button>
          <span class="section-title">从网页接收</span>
        </div>
      </div>
      <div v-show="!sectionCollapsed.receive" class="section-body receive-body">
        <div class="status-row">
          <span class="status-label">状态：</span>
          <span
            class="status-dot"
            :style="{ backgroundColor: captureStatusDot }"
          ></span>
          <span class="status-value">{{ captureStatusText }}</span>
        </div>
        <div v-if="hasReceivedImage" class="receive-preview-wrap">
          <img
            :src="receivedImageSrc"
            alt="接收到的图片"
            class="receive-preview-img"
            title="点击查看大图"
            @click="openReceivePreview"
          />
          <div class="preview-hint">{{ receivedImageName }} / {{ receivedImageSize }} · 点击预览图查看大图</div>
        </div>
        <div v-else class="hint-text">等待网页端发送图片...</div>
        <div v-if="receiveError" class="receive-error">{{ receiveError }}</div>
        <div v-if="receivedImagePendingManual" class="send-warning">
          自动置入已取消；点开预览图后可手动置入文档。
        </div>

        <div class="temp-info">
          <span class="field-value dim">
            网页传来缓存：{{ cacheStats.webIn.count }} 张 / {{ cacheStats.webIn.totalSizeMB }} MB
          </span>
        </div>
      </div>
    </div>

    <!-- Section 5: Export Snapshot -->
    <div v-if="exportPanelEnabled" class="section section-export">
      <div class="section-header" data-section-key="export" @dblclick="onSectionHeaderDblClick">
        <div class="section-heading">
          <button
            class="section-toggle"
            :class="{ collapsed: sectionCollapsed.export }"
            :aria-label="sectionCollapsed.export ? '展开导出快照' : '折叠导出快照'"
            @click="toggleSection('export')"
          ><span class="section-chevron"></span></button>
          <span class="section-title">导出快照</span>
        </div>
      </div>
      <div v-show="!sectionCollapsed.export" class="section-body">
        <div class="button-row export-action-stack">
          <button class="btn btn-primary" :disabled="snapshotExporting" @click="runSnapshotExport">
            {{ snapshotExporting ? "导出中..." : "导出快照" }}
          </button>
          <button class="btn btn-secondary" :disabled="!snapshotLastFolder" @click="openLastSnapshotFolder">
            打开文件夹
          </button>
        </div>
        <div class="settings-row">
          <span class="settings-label">导出位置</span>
          <div class="button-row">
            <button
              class="btn btn-sm"
              :class="{ 'btn-mode-active': snapshotDestination === 'default' }"
              @click="setSnapshotDestination('default')"
            >默认位置</button>
            <button
              class="btn btn-sm"
              :class="{ 'btn-mode-active': snapshotDestination === 'document' }"
              @click="setSnapshotDestination('document')"
            >当前文件旁边</button>
          </div>
        </div>
        <div class="hint-text annotation">
          默认位置是缓存目录的 snapshots 子文件夹；当前文件旁边是文档所在目录的「文档名-assets」文件夹。
        </div>
        <div class="settings-row">
          <span class="settings-label">目标图层</span>
          <div class="button-row">
            <button
              class="btn btn-sm"
              :class="{ 'btn-mode-active': !snapshotMerge }"
              @click="snapshotMerge = false"
            >当前图层</button>
            <button
              class="btn btn-sm"
              :class="{ 'btn-mode-active': snapshotMerge }"
              @click="snapshotMerge = true"
            >合并图层</button>
          </div>
        </div>
        <div class="hint-text annotation">
          当前图层只导出当前层；合并图层从临时副本合并可见图层。有选区时只导出选区内容，原文档图层不会被修改。
        </div>
        <div v-if="snapshotError" class="bridge-inline-warning">{{ snapshotError }}</div>
        <div v-if="snapshotLastPath" class="hint-text">已导出：{{ snapshotLastPath }}</div>
      </div>
    </div>

    <!-- Section 6: Settings -->
    <div id="ps-settings-section" class="section section-settings">
      <div class="section-header" data-section-key="settings" @dblclick="onSectionHeaderDblClick">
        <div class="section-heading">
          <button
            class="section-toggle"
            :class="{ collapsed: sectionCollapsed.settings }"
            :aria-label="sectionCollapsed.settings ? '展开设置' : '折叠设置'"
            @click="toggleSection('settings')"
          ><span class="section-chevron"></span></button>
          <span class="section-title">设置</span>
        </div>
      </div>
      <div v-show="!sectionCollapsed.settings" class="section-body">
        <div class="settings-group-title">遇到问题</div>
        <div class="button-row">
          <button
            class="btn btn-primary btn-lg"
            :disabled="diagRunning"
            @pointerdown.left="runBridgeDiagnostics"
            @click="runBridgeDiagnostics"
          >
            {{ diagRunning ? "排查中..." : "链路排查" }}
          </button>
        </div>
        <div class="settings-row">
          <span class="settings-label">使用声明</span>
          <button class="btn btn-sm" @click="openUsageStatement">查看全文</button>
        </div>
        <div class="hint-text annotation">
          运行位置决定 PS 和网页之间在本机互传，还是在本机与局域网另一台设备之间互传。当前：{{ bridgeMode === 'lan' ? '本机 Photoshop ↔ 局域网另一台设备上的网页' : '本机 Photoshop ↔ 本机网页' }}。
        </div>
        <div v-if="bridgeMode === 'lan'" class="hint-text lan-mode-note annotation">
          将网页侧插件脚本安装在您局域网中的另一台设备上；本模式下，本机 Photoshop 插件与另一台设备的网页插件可以互访。
        </div>
        <div class="settings-row">
          <span class="settings-label">图片压缩</span>
          <label class="compress-row">
            <input type="checkbox" v-model="compressBeforeSend" />
            <span>压缩从 PS 传出的图片（长边 2048px）</span>
          </label>
        </div>
        <div class="hint-text annotation">
          本功能用于压缩从 PS 传输的图片；压缩一般不会影响生成图像的尺寸和质量。不勾选时按原尺寸导出；单张超过 20MB 会自动压缩并提示。
        </div>
        <div class="settings-row">
          <span class="settings-label">缓存目录</span>
          <div class="button-row">
            <button class="btn btn-sm" @click="openCacheRootFolder">打开文件夹</button>
            <button class="btn btn-sm btn-danger" @click="requestClearAllCaches">清除全部缓存</button>
          </div>
        </div>
        <div class="hint-text annotation">
          打开的是缓存根目录；清除会清空 PS 发出、网页传来、外部图片和默认 snapshots 快照缓存（不会清理文档旁的「文档名-assets」）。
        </div>
        <div class="settings-row">
          <span class="settings-label">扩展功能</span>
          <div class="button-row">
            <button
              class="btn btn-sm"
              :class="{ 'btn-mode-active': manualPanelEnabled }"
              @click="setManualPanelEnabled(!manualPanelEnabled)"
            >手动置入</button>
            <button
              class="btn btn-sm"
              :class="{ 'btn-mode-active': exportPanelEnabled }"
              @click="setExportPanelEnabled(!exportPanelEnabled)"
            >导出快照</button>
          </div>
        </div>
        <div class="settings-row shortcut-settings-row">
          <span class="settings-label">预览快捷键</span>
          <div class="shortcut-list">
            <div class="shortcut-line">
              <span class="shortcut-scope">发送大图</span>
              <span><kbd>Enter</kbd> 重新发送</span>
              <span class="shortcut-sep">·</span>
              <span><kbd>Esc</kbd> 退出</span>
            </div>
            <div class="shortcut-line">
              <span class="shortcut-scope">接收大图</span>
              <span><kbd>←</kbd> / <kbd>Page Up</kbd> 上一张</span>
              <span class="shortcut-sep">·</span>
              <span><kbd>→</kbd> / <kbd>Page Down</kbd> 下一张</span>
              <span class="shortcut-sep">·</span>
              <span><kbd>Home</kbd> 首页</span>
              <span class="shortcut-sep">·</span>
              <span><kbd>End</kbd> 末页</span>
              <span class="shortcut-sep">·</span>
              <span><kbd>Enter</kbd> 置入文档</span>
              <span class="shortcut-sep">·</span>
              <span><kbd>Esc</kbd> 退出</span>
            </div>
            <div class="shortcut-note">仅在插件面板获得键盘焦点时生效。</div>
          </div>
        </div>
        <div class="settings-row">
          <span class="settings-label">显示日志</span>
          <button
            class="btn btn-sm"
            :class="{ 'btn-mode-active': logPanelEnabled }"
            @click="toggleLogPanel"
          >{{ logPanelEnabled ? "关闭" : "显示" }}</button>
        </div>
      </div>
    </div>

    <!-- Section 6: Log -->
    <div v-if="logPanelEnabled" class="section section-log">
      <div class="section-header log-header" data-section-key="log" @dblclick="onSectionHeaderDblClick">
        <div class="section-heading">
          <button
            class="section-toggle"
            :class="{ collapsed: sectionCollapsed.log }"
            :aria-label="sectionCollapsed.log ? '展开日志' : '折叠日志'"
            @click="toggleSection('log')"
          ><span class="section-chevron"></span></button>
          <span class="section-title">日志</span>
          <div class="log-jump-actions">
            <button class="btn btn-sm" @click="scrollLogToTop">顶部</button>
            <button class="btn btn-sm" @click="scrollLogToBottom">底部</button>
          </div>
        </div>
        <div class="log-header-actions">
          <button class="btn btn-sm" @click="copyAllLogs">复制</button>
          <button
            class="btn btn-sm"
            :class="clearConfirm ? 'btn-danger' : ''"
            @click="clearAllLogs"
          >
            {{ clearConfirm ? "确认清空？" : "清空" }}
          </button>
        </div>
      </div>
      <div v-show="!sectionCollapsed.log" ref="logContainer" class="log-container">
        <div
          v-for="entry in logs"
          :key="entry.id"
          class="log-entry"
          :class="'log-' + entry.level"
        >
          <span class="log-time">{{ entry.time }}</span>
          <span class="log-msg">{{ entry.message }}</span>
        </div>
      </div>
    </div>

    <div v-if="usageModalVisible" class="modal-backdrop">
      <div class="modal-card usage-modal">
        <div class="modal-title">{{ USAGE_STATEMENT_TITLE }} · {{ USAGE_STATEMENT_VERSION }}</div>
        <div class="modal-body usage-modal-body">{{ USAGE_STATEMENT_TEXT }}</div>
        <label class="usage-consent-line is-locked">
          <input type="checkbox" checked disabled />
          <span>{{ USAGE_CONSENT_LABEL }}</span>
        </label>
        <div class="button-row modal-actions">
          <button class="btn" @click="closeUsageStatement">关闭</button>
        </div>
      </div>
    </div>

    <div v-if="cacheClearAllVisible" class="modal-backdrop">
      <div class="modal-card">
        <div class="modal-title">清除全部缓存？</div>
        <div class="modal-body">
          当前操作将清除 PS 发出、网页传来、外部图片和默认 snapshots 缓存中的所有文件；不会清理文档旁的「文档名-assets」。是否继续？
        </div>
        <div class="button-row modal-actions">
          <button class="btn btn-danger" :disabled="cacheClearAllRunning" @click="confirmClearAllCaches">
            {{ cacheClearAllRunning ? "清除中..." : "继续清除" }}
          </button>
          <button class="btn" :disabled="cacheClearAllRunning" @click="cancelClearAllCaches">取消</button>
        </div>
      </div>
    </div>

    <div v-if="largeImageWarning" class="modal-backdrop">
      <div class="modal-card">
        <div class="modal-title">图片较大，确认置入？</div>
        <div class="modal-body">
          {{ largeImageWarning.name }} 约 {{ largeImageWarning.sizeMB }} MB
          （{{ largeImageWarning.width }}×{{ largeImageWarning.height }}），超过 20MB。
          直接置入可能导致 Photoshop 崩溃。建议先取消，确认后再手动置入。
        </div>
        <div class="button-row modal-actions">
          <button class="btn btn-danger" @click="resolveLargeImage(true)">继续置入</button>
          <button class="btn" @click="resolveLargeImage(false)">取消，稍后手动置入</button>
        </div>
      </div>
    </div>

    <div v-if="diagVisible" class="modal-backdrop">
      <div class="modal-card diag-modal">
        <div class="modal-title">链路排查结果</div>
        <div class="modal-body diag-modal-body">
          <div v-if="diagRunning" class="hint-text">正在排查...</div>
          <div v-else>
            <div class="diag-guide">
              如果 PS 关不掉、或新的权限窗拉不起来：多半是有旧权限窗藏在后台。把鼠标移到任务栏的 Photoshop 图标，
              在缩略图里找到权限弹窗，点它右上角的 ✕ 关闭；然后「停止桥接」→「启动桥接」重新申请。
            </div>
            <div v-if="diagError" class="conn-error">{{ diagError }}</div>
            <div v-for="check in diagChecks" :key="check.id" class="diag-item" :class="'diag-' + check.status">
              <span class="diag-status">{{ check.status === 'ok' ? '✓' : check.status === 'error' ? '✕' : check.status === 'warn' ? '!' : 'i' }}</span>
              <div class="diag-text">
                <div class="diag-label">{{ check.label }}</div>
                <div class="diag-detail">{{ check.detail }}</div>
                <div v-if="check.status !== 'ok'" class="diag-fix">处理建议：{{ diagSolution(check) }}</div>
              </div>
            </div>
            <div class="hint-text">结果已同步写入「日志」。</div>
          </div>
        </div>
        <div class="button-row modal-actions">
          <button class="btn" :disabled="diagRunning" @click="runBridgeDiagnostics">
            {{ diagRunning ? "排查中..." : "重新排查" }}
          </button>
          <button class="btn" :disabled="!diagChecks.length" @click="copyDiagnostics">复制结果</button>
          <button class="btn" @click="closeDiagnostics">关闭</button>
        </div>
      </div>
    </div>

    <!-- 发送到网页：点击预览图后的面板内大图 -->
    <div v-if="sendPreviewOpen && hasImage" class="preview-overlay" @click="onSendPreviewBackdropClick">
      <div class="preview-overlay-card">
        <div class="preview-overlay-top">
          <span class="preview-overlay-meta">{{ imagePlaceholderName || "选区图片" }} · {{ imagePlaceholderWidth }}×{{ imagePlaceholderHeight }}</span>
          <button type="button" class="preview-overlay-close" aria-label="关闭大图" @click="sendPreviewOpen = false">✕</button>
        </div>
        <div class="preview-overlay-stage">
          <div class="preview-overlay-figure">
            <img :src="imagePlaceholderSrc" alt="发送预览大图" class="preview-overlay-img" />
            <div class="preview-overlay-actions">
              <button type="button" class="btn btn-primary" :disabled="oneClickSending" @click="sendExistingImage">
                {{ oneClickSending ? "发送中..." : "重新发送" }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 从网页接收：点击预览图后的面板内大图与翻页/置入 -->
    <div v-if="receivePreviewOpen && hasReceivedImage" class="preview-overlay" @click="onReceivePreviewBackdropClick">
      <div class="preview-overlay-card">
        <div class="preview-overlay-top">
          <span class="preview-overlay-meta">{{ receivedImageName }} / {{ receivedImageSize }}</span>
          <button type="button" class="preview-overlay-close" aria-label="关闭大图" @click="closeReceivePreview">✕</button>
        </div>
        <div class="preview-overlay-stage">
          <div class="preview-overlay-figure">
            <img :src="receivedImageSrc" alt="接收图片大图" class="preview-overlay-img" />
            <div class="preview-overlay-actions receive-nav-actions">
              <button
                type="button"
                class="history-nav-btn"
                :disabled="currentHistoryIdx === -1"
                aria-label="首页"
                title="首页"
                @click="goToHistoryFirst"
              >
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
                  <path d="M5 5v14" /><path d="M19 5 8 12l11 7V5z" />
                </svg>
              </button>
              <button
                type="button"
                class="history-nav-btn"
                :disabled="currentHistoryIdx === -1"
                aria-label="上一张"
                title="上一张"
                @click="goToHistoryPrev"
              >
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
                  <path d="M18 5 7 12l11 7V5z" />
                </svg>
              </button>
              <button type="button" class="btn btn-primary" @click="placeCurrentReceivedImage">置入文档</button>
              <button
                type="button"
                class="history-nav-btn"
                :disabled="receiveHistory.length === 0 || currentHistoryIdx >= receiveHistory.length - 1"
                aria-label="下一张"
                title="下一张"
                @click="goToHistoryNext"
              >
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
                  <path d="M6 5l11 7L6 19V5z" />
                </svg>
              </button>
              <button
                type="button"
                class="history-nav-btn"
                :disabled="receiveHistory.length === 0 || currentHistoryIdx >= receiveHistory.length - 1"
                aria-label="末页"
                title="末页"
                @click="goToHistoryLast"
              >
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
                  <path d="M6 5l11 7L6 19V5z" /><path d="M19 5v14" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

  </div>
</template>

<style scoped>
/* ===== Root ===== */
.panel-root {
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 100%;
  background: #1a1d23;
}

.top-toolbar {
  display: flex;
  gap: 6px;
  flex: 0 0 auto;
  justify-content: space-between;
}

/* ===== Section ===== */
.section {
  border: 1px solid #2a3040;
  border-radius: 6px;
  overflow: hidden;
  background: #1f252e;
}

.section-header {
  display: flex;
  align-items: center;
  background: #252b36;
  padding: 6px 10px;
  border-bottom: 1px solid #2a3040;
  user-select: none;
  -webkit-user-select: none;
}

.section-heading {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.section-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 0;
  background: transparent;
  color: #8fa3b8;
  cursor: pointer;
}

.section-toggle:hover {
  color: #d4dde9;
}

.section-chevron {
  width: 0;
  height: 0;
  border-top: 4px solid transparent;
  border-bottom: 4px solid transparent;
  border-left: 5px solid currentColor;
  transform: rotate(90deg);
  transition: transform 0.12s ease;
}

.section-toggle.collapsed .section-chevron {
  transform: rotate(0deg);
}

.settings-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.settings-label {
  color: #9bacc0;
  font-size: 13px;
}

.shortcut-settings-row {
  flex-direction: column;
  align-items: stretch;
  gap: 5px;
  margin-top: 4px;
  padding-top: 6px;
  border-top: 1px solid #2a3040;
}

.shortcut-settings-row .settings-label {
  color: #a8b8c8;
  font-size: 13px;
}

.shortcut-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: #a8b8c8;
  font-size: 12px;
  line-height: 1.65;
}

.shortcut-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
}

.shortcut-scope {
  margin-right: 2px;
  color: #d4dde9;
  font-weight: 600;
}

.shortcut-sep {
  color: #526273;
}

.shortcut-list kbd {
  display: inline-block;
  padding: 0 6px;
  border: 1px solid #3a4452;
  border-radius: 3px;
  background: #202631;
  color: #d4dde9;
  font-family: inherit;
  font-size: 11px;
  line-height: 1.7;
}

.shortcut-note {
  color: #6f7d8c;
  font-size: 11px;
  line-height: 1.5;
}

.section-settings .settings-row {
  gap: 10px;
  margin: 4px 0;
}

.section-settings .settings-row.shortcut-settings-row {
  gap: 6px;
  margin-top: 6px;
  padding-top: 8px;
}

.section-settings .button-row {
  gap: 8px;
}

.section-settings .hint-text {
  margin: 4px 0 6px;
  color: #7f8fa2;
  font-size: 12px;
  line-height: 1.6;
}

.section-settings .btn-sm {
  padding: 3px 9px;
  font-size: 12px;
}

.section-settings .section-body > .settings-group-title:first-child {
  margin-top: 0;
}

.conn-handshake-note {
  margin-bottom: 8px;
  padding: 8px 10px;
  border-left: 2px solid #3d8bff;
  background: #1a2028;
  color: #aebdcd;
  font-size: 12px;
  line-height: 1.6;
}

.panel-root.simple-mode .annotation {
  display: none !important;
}

/* Explanatory copy: indent every wrapped line, not just the first line. */
.annotation,
.bridge-start-hint {
  padding-left: 2em !important;
}

/* Visual order: manual placement is intentionally below receive. */
.section-bridge { order: 1; }
.section-prep { order: 2; }
.section-receive { order: 3; }
.section-manual { order: 4; }
.section-export { order: 5; }
.section-settings { order: 6; }
.section-log { order: 7; }

/* Bridge-offline: keep the native UI/layout intact, only dim unavailable areas.
   Do not unmount sections or change WebView2 lifecycle.
   手动置入走宿主本地接口、不依赖桥接，所以不再一起置灰。 */
.panel-root.bridge-offline .section-prep,
.panel-root.bridge-offline .section-receive {
  opacity: 0.42;
  pointer-events: none;
}

.section-title {
  font-size: 12px;
  font-weight: 600;
  color: #a0b0c0;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.section-body {
  padding: 8px 10px;
}

/* ===== Status Row ===== */
.status-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}

.status-label {
  color: #8899aa;
  font-size: 12px;
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.status-value {
  color: #c0ccd8;
  font-size: 12px;
}

/* ===== Field Row ===== */
.field-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-bottom: 4px;
}

.field-label {
  color: #8899aa;
  font-size: 12px;
  flex-shrink: 0;
  min-width: 48px;
}

.field-value {
  color: #c0ccd8;
  font-size: 12px;
  word-break: break-all;
}

.dim {
  color: #556677;
  font-style: italic;
}

/* ===== Compress Option ===== */
.compress-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  font-size: 12px;
  color: #a8b8c8;
  cursor: pointer;
  user-select: none;
}

.compress-row input {
  margin: 0;
  cursor: pointer;
}

/* ===== Image Preview ===== */
.image-preview-area {
  margin: 6px 0;
  position: relative;
  display: inline-block;
  cursor: pointer;
}

.image-preview {
  display: block;
  max-width: 100%;
  border: 1px solid #3a4558;
  border-radius: 4px;
}

.image-clear-btn {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 20px;
  height: 20px;
  font-size: 12px;
  line-height: 1;
  color: #c0ccd8;
  background: rgba(26, 29, 35, 0.8);
  border: 1px solid #3a4452;
  border-radius: 3px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  transition: background 0.15s, border-color 0.15s;
}
.image-clear-btn:hover {
  background: #8a2a2a;
  border-color: #aa3a3a;
  color: #fff;
}

.image-clear-hint {
  position: absolute;
  bottom: 2px;
  right: 4px;
  font-size: 9px;
  color: #556677;
  background: rgba(26, 29, 35, 0.8);
  padding: 1px 4px;
  border-radius: 2px;
}

/* ===== Manual Placement ===== */
.drop-zone {
  border: 2px dashed #4a5a6f;
  border-radius: 6px;
  padding: 16px 10px;
  text-align: center;
  font-size: 11px;
  color: #8899aa;
  background: rgba(255, 255, 255, 0.02);
  cursor: pointer;
  user-select: none;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
  outline: none;
}

.drop-zone:focus {
  border-color: #1a6aaa;
}

.drop-zone-hover {
  border-color: #40c0ff;
  background: rgba(64, 192, 255, 0.08);
  color: #d4dde9;
}

.thumb-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.thumb-item {
  position: relative;
  width: 64px;
  height: 64px;
  border: 1px solid #3a4558;
  border-radius: 4px;
  overflow: hidden;
  background: #161920;
}

.thumb-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.thumb-remove {
  position: absolute;
  top: 1px;
  right: 1px;
  width: 16px;
  height: 16px;
  padding: 0;
  font-size: 10px;
  line-height: 1;
  color: #c0ccd8;
  background: rgba(26, 29, 35, 0.85);
  border: 1px solid #3a4452;
  border-radius: 3px;
  cursor: pointer;
}

.thumb-remove:hover {
  background: #8a2a2a;
  border-color: #aa3a3a;
  color: #fff;
}

/* ===== Send Warning ===== */
.send-warning {
  color: #e04040;
  font-size: 11px;
  margin-top: 4px;
  line-height: 1.4;
}

/* ===== LAN Connection ===== */
.conn-box {
  margin: 6px 0;
  padding: 10px 12px;
  border: 1px solid #2a3040;
  border-radius: 4px;
  background: #161920;
}

.conn-toolbar {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 6px;
}

.conn-error {
  color: #e05a5a;
  font-size: 12px;
  line-height: 1.6;
  margin-bottom: 6px;
}

.conn-recovery {
  flex-wrap: wrap;
}

.conn-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 6px 0;
}

.conn-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.conn-row-action {
  justify-content: flex-end;
  margin-top: 2px;
}

.conn-row-action .conn-label,
.conn-row-action .conn-value {
  display: none;
}

.conn-label {
  color: #8899aa;
  font-size: 12px;
  flex-shrink: 0;
  min-width: 32px;
}

.conn-value {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  line-height: 1.55;
  color: #7dd3fc;
  word-break: break-all;
  font-family: "Courier New", Consolas, monospace;
  user-select: text;
}

.token-value {
  letter-spacing: 1px;
}

.conn-tip {
  margin-top: 6px;
  font-size: 12px;
  color: #8899aa;
  line-height: 1.6;
}

.conn-tip b {
  color: #c0ccd8;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px 5px;
}

/* ===== Buttons ===== */
.button-row {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}

.manual-action-stack {
  flex-direction: column;
  align-items: stretch;
}

.export-action-stack {
  flex-direction: column;
  align-items: center;
}

.export-action-stack .btn {
  min-width: 120px;
}

.btn {
  border: 1px solid #3a4452;
  border-radius: 4px;
  padding: 4px 12px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  transition: transform 0.08s ease, background-color 0.15s ease, border-color 0.15s ease, filter 0.15s ease;
  color: #d4dde9;
  background: #28303a;
}

.btn:active:not(:disabled) {
  transform: scale(0.96);
  filter: brightness(1.15);
}

.btn:hover {
  background: #313c49;
  border-color: #4a5a6f;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

@keyframes btn-press {
  0% { transform: scale(1); }
  35% { transform: scale(0.94); filter: brightness(1.25); }
  100% { transform: scale(1); }
}

button.btn-pressed {
  animation: btn-press 180ms ease;
}

.btn-mode-active,
.btn-mode-active:disabled {
  opacity: 1;
  color: #4ade80;
  border-color: #2f7d4f;
  background: rgba(74, 222, 128, 0.12);
  font-weight: 600;
}

.btn-primary {
  background: #1a5a8a;
  border-color: #1a6aaa;
}

.btn-primary:hover {
  background: #1f6a9a;
  border-color: #2a7aba;
}

.btn-secondary {
  background: #28303a;
  border-color: #3a4452;
}

.btn-danger {
  background: #8a2a2a;
  border-color: #aa3a3a;
}

.btn-danger:hover {
  background: #9a3a3a;
  border-color: #ba4a4a;
}

/* ===== Temp Info ===== */
.temp-info {
  margin-top: 4px;
}

/* ===== Pagination ===== */
.pagination-row {
  display: flex;
  gap: 4px;
  margin-top: 6px;
}

/* ===== Resizable Receive Preview ===== */
.receive-preview-container {
  position: relative;
  display: block;
  overflow: hidden;
  border: 1px solid #3a4558;
  border-radius: 4px;
  background: #161920;
  margin: 6px 0;
  min-height: 80px;
}

.receive-preview-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.receive-resize-handle {
  height: 6px;
  cursor: ns-resize;
  background: #2a3040;
  border-radius: 0 0 4px 4px;
  margin: -2px 0 6px 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.receive-resize-handle:hover {
  background: #3a5a8a;
}

.receive-resize-grip {
  width: 30px;
  height: 3px;
  background: #556677;
  border-radius: 2px;
}

/* ===== Receive History ===== */
.receive-history {
  margin-top: 8px;
  border-top: 1px solid #2a3040;
  padding-top: 6px;
}

.history-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
}

.history-title {
  font-size: 11px;
  font-weight: 600;
  color: #8899aa;
}

.history-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 4px;
  border-radius: 3px;
  cursor: pointer;
  transition: background 0.15s;
}

.history-item:hover {
  background: #252b36;
}

.history-item-active {
  background: #1a3a5a;
  border-radius: 3px;
}

.history-time {
  font-size: 10px;
  color: #556677;
  flex-shrink: 0;
  font-family: "Courier New", Consolas, monospace;
}

.history-name {
  font-size: 11px;
  color: #c0ccd8;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-size {
  font-size: 10px;
  color: #667788;
  flex-shrink: 0;
}

/* ===== Small Button Variant ===== */
.btn-sm {
  padding: 2px 8px;
  font-size: 11px;
}

/* ===== Hint Text ===== */
.hint-text {
  color: #556677;
  font-size: 11px;
  font-style: italic;
  margin-top: 4px;
}

.bridge-permission-hint {
  margin-top: 6px;
  line-height: 1.45;
}

/* ===== Log Header ===== */
.log-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.log-header-actions {
  display: flex;
  gap: 4px;
}

.log-jump-actions {
  display: flex;
  gap: 4px;
  margin-left: 4px;
}

/* ===== Section-specific: Log ===== */
.section-log {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.log-container {
  flex: 0 0 auto;
  overflow-y: auto;
  padding: 4px 8px;
  height: 220px;
  min-height: 0;
  max-height: 220px;
  background: #161920;
  font-family: "Courier New", Consolas, monospace;
  font-size: 11px;
}

.log-entry {
  padding: 2px 0;
  display: flex;
  gap: 8px;
  line-height: 1.4;
}

.log-time {
  color: #556677;
  flex-shrink: 0;
  white-space: nowrap;
}

.log-msg {
  color: #8899aa;
  word-break: break-all;
}

.log-info .log-msg {
  color: #8899aa;
}

.log-success .log-msg {
  color: #50a050;
}

.log-warn .log-msg {
  color: #c0a040;
}

.log-error .log-msg {
  color: #c04040;
}

/* ===== Modal ===== */
/* ===== 使用声明：首次同意门 + 全文弹窗 ===== */
.usage-gate {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: #14171b;
  display: flex;
  padding: 10px;
}
.usage-gate-card {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: #1c2026;
  border: 1px solid #2c3440;
  border-radius: 8px;
  padding: 12px;
  min-height: 0;
}
.usage-gate-title { font-size: 14px; font-weight: 700; color: #e6edf5; }
.usage-gate-version { font-size: 11px; color: #7f8a97; }
.usage-gate-body {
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
.usage-consent-line {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  font-size: 12px;
  color: #cfd9e4;
  line-height: 1.5;
}
.usage-consent-line input { margin-top: 2px; }
.usage-consent-line.is-locked { color: #7f8a97; }
.usage-gate-btn { align-self: flex-start; }
.usage-modal { max-width: 760px; }
.usage-modal-body {
  max-height: 60vh;
  overflow: auto;
  white-space: pre-wrap;
  font-size: 12px;
  line-height: 1.6;
  color: #c3cedb;
  background: #15181d;
  border: 1px solid #2a323d;
  border-radius: 6px;
  padding: 10px;
}

.modal-backdrop {  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.65);
}

.modal-card {
  width: 100%;
  max-width: 320px;
  padding: 14px;
  border: 1px solid #3a4452;
  border-radius: 6px;
  background: #1f252e;
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.5);
}

.diag-modal {
  max-width: 720px;
}

.diag-modal-body {
  max-height: 70vh;
  overflow: auto;
}

.diag-guide {
  margin-bottom: 10px;
  padding: 8px 10px;
  border: 1px solid #6d571c;
  border-radius: 7px;
  background: #33290f;
  color: #fde9ae;
  font-size: 12px;
  line-height: 1.55;
}

.diag-fix {
  margin-top: 4px;
  color: #fcd34d;
  font-size: 11.5px;
  line-height: 1.5;
}

.btn-lg {
  font-size: 13px;
  line-height: 1.4;
  padding: 4px 12px;
}

.settings-group-title {
  margin: 12px 0 6px;
  color: #b9c8d7;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.5px;
}

.modal-title {
  margin-bottom: 8px;
  color: #f0c040;
  font-size: 14px;
  font-weight: 600;
}

.modal-body {
  color: #c0ccd8;
  font-size: 12px;
  line-height: 1.6;
}

.modal-actions {
  flex-wrap: wrap;
  margin-top: 12px;
}

.bridge-inline-warning {
  margin-top: 6px;
  padding: 6px 8px;
  border-left: 2px solid #e0b84f;
  background: #2a261c;
  color: #e0c47a;
  font-size: 11px;
  line-height: 1.45;
}

.manual-error {
  margin-top: 6px;
  padding: 6px 8px;
  border-left: 2px solid #e05a5a;
  background: #2a1c1c;
  color: #f08080;
  font-size: 11px;
  line-height: 1.45;
}

.bridge-diag-inline {
  margin-top: 8px;
  padding: 8px;
  border: 1px solid #2a3442;
  border-radius: 4px;
  background: #1a2028;
}

.bridge-diag-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
  color: #d4dde9;
  font-size: 12px;
  font-weight: 600;
}

.bridge-diag-actions {
  display: flex;
  gap: 4px;
}

.diag-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid #2a3442;
}

.diag-item:last-child {
  border-bottom: 0;
}

.diag-status {
  flex: 0 0 16px;
  font-weight: 700;
  text-align: center;
}

.diag-text {
  min-width: 0;
}

.diag-label {
  color: #d4dde9;
  font-size: 12px;
  font-weight: 600;
}

.diag-detail {
  margin-top: 2px;
  color: #8fa0b2;
  font-size: 11px;
  line-height: 1.45;
  word-break: break-all;
}

.diag-ok .diag-status { color: #4fc36b; }
.diag-warn .diag-status { color: #e0b84f; }
.diag-error .diag-status { color: #e06c6c; }
.diag-info .diag-status { color: #6fa8dc; }

.lan-mode-note {
  margin-top: 8px;
  padding: 8px 10px;
  border-left: 2px solid #3d8bff;
  background: #1a2028;
  color: #aebdcd;
  font-style: normal;
  line-height: 1.55;
}

/* 状态区：一句结论 + 三行事实 */
.status-conclusion {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.45;
}
.status-conclusion.tone-ok { color: #b9f5cf; background: #14301f; border-color: #2c6b45; }
.status-conclusion.tone-wait { color: #fde9ae; background: #33290f; border-color: #6d571c; }
.status-conclusion.tone-err { color: #fbc6c6; background: #3a1a1a; border-color: #7a2f2f; }
.status-conclusion.tone-muted { color: #cbd2da; background: #24282e; border-color: #3a4048; }
.status-led {
  flex: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #8b949e;
}
.tone-ok .status-led { background: #4ade80; }
.tone-wait .status-led { background: #fbbf24; }
.tone-err .status-led { background: #f87171; }
.status-facts { border-top: 1px dashed rgba(255, 255, 255, 0.12); }
.status-fact {
  display: grid;
  grid-template-columns: 76px 1fr;
  gap: 8px;
  padding: 5px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.08);
  font-size: 12.5px;
}
.fact-key { color: #8fa0b2; }
.fact-value { color: #dfe4ea; overflow-wrap: break-word; }
.fact-value.tone-ok { color: #86efac; }
.fact-value.tone-wait { color: #fcd34d; }
.fact-value.tone-err { color: #fca5a5; }
.fact-value.tone-muted { color: #9aa3ad; }

.status-fact-actions {
  padding-top: 0;
  padding-bottom: 7px;
}

.status-inline-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.status-fact-conn {
  padding-top: 0;
  padding-bottom: 8px;
}

.status-fact-conn .conn-box {
  margin: 0;
}

.status-fact-actions .btn-sm,
.status-fact-conn .btn-sm {
  padding: 3px 9px;
  font-size: 12px;
}

.bridge-wait-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding: 7px 10px;
  border: 1px solid #6d571c;
  border-radius: 7px;
  background: #33290f;
  color: #fde9ae;
  font-size: 12px;
  line-height: 1.5;
}

.bridge-wait-text { flex: 1; }

.status-version {
  margin-bottom: 6px;
  color: #7f8a97;
  font-size: 11px;
  letter-spacing: 0.3px;
}

.bridge-inline-warning.with-jump {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.bridge-warning-text { flex: 1; }

.receive-error {
  margin-top: 6px;
  padding: 6px 8px;
  border: 1px solid #7f2d2d;
  border-radius: 6px;
  background: #3a1c1c;
  color: #fca5a5;
  font-size: 12px;
  line-height: 1.5;
}

.bridge-warn-hint {
  margin-top: 6px;
  padding: 7px 10px;
  border: 1px solid #6d571c;
  border-radius: 7px;
  background: #33290f;
  color: #fde9ae;
  font-size: 12px;
  line-height: 1.5;
}

/* ===== 启动服务（bootstrap）===== */
.startup-root {
  min-height: 100vh;
  height: 100%;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 22px 18px;
  background: #1a1d23;
  color: #d4dde9;
}

.startup-content {
  width: 100%;
  max-width: 360px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
}

.startup-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-width: 200px;
  max-width: 100%;
  padding: 10px 22px;
  border: 1px solid #1a6aaa;
  border-radius: 6px;
  background: #1a5a8a;
  color: #fff;
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
}

.startup-btn:hover:not(:disabled) {
  background: #1f6a9a;
  border-color: #2a7aba;
}

.startup-btn:disabled,
.startup-btn-disabled {
  background: #3a424d;
  border-color: #4a5563;
  color: #9aa7b3;
  cursor: default;
}

.startup-spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  border: 2px solid rgba(255, 255, 255, 0.2);
  border-top-color: #aebdca;
  border-radius: 50%;
  animation: startup-spin 0.9s linear infinite;
}

@keyframes startup-spin {
  to { transform: rotate(360deg); }
}

.startup-warn {
  color: #f0c36d;
  font-size: 13px;
  line-height: 1.75;
}

.startup-error {
  max-width: 330px;
  color: #f87171;
  font-size: 13px;
  line-height: 1.6;
}

.startup-hint {
  color: #f0c36d;
  font-size: 14px;
  line-height: 1.6;
}

.startup-links {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px 16px;
}

.startup-link {
  padding: 0;
  border: none;
  background: none;
  color: #6cb6ff;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.6;
  text-decoration: underline;
  cursor: pointer;
}

.startup-link:hover {
  color: #9bceff;
}

.startup-help {
  max-width: 340px;
  padding: 9px 11px;
  border: 1px solid #313c49;
  border-radius: 6px;
  background: #202631;
  color: #9fb1c4;
  font-size: 12px;
  line-height: 1.8;
  text-align: left;
}

/* ===== 发送/接收：居中、预览限制与面板内大图 ===== */
.section-prep > .section-body,
.section-receive > .section-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 6px;
}

.section-prep .section-body .button-row,
.section-receive .section-body .button-row {
  justify-content: center;
  width: 100%;
}

.section-prep .field-row,
.section-receive .status-row,
.section-prep .temp-info,
.section-receive .temp-info {
  justify-content: center;
  text-align: center;
}

.section-prep .send-warning,
.section-receive .send-warning,
.section-receive .receive-error {
  text-align: center;
}

.send-preview-wrap,
.receive-preview-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  max-width: 100%;
}

.image-preview,
.receive-preview-img {
  display: block;
  width: auto;
  height: auto;
  max-width: 240px;
  max-height: 240px;
  object-fit: contain;
  border: 1px solid #3a4558;
  border-radius: 4px;
  cursor: zoom-in;
}

.receive-preview-img {
  margin: 0 auto;
}

.preview-hint {
  max-width: 260px;
  color: #7f8a97;
  font-size: 10px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.send-action-row .btn {
  min-width: 160px;
  padding: 6px 16px;
  font-size: 13px;
}

.capture-mode-row {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 18px;
  margin-top: 2px;
  color: #a8b8c8;
  font-size: 12px;
}

.capture-mode-option {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  user-select: none;
}

.capture-mode-option input {
  margin: 0;
  cursor: pointer;
}

.status-compact {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  margin-left: 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 600;
}

.status-compact::before {
  content: "";
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.status-compact.tone-ok { color: #86efac; }
.status-compact.tone-wait { color: #fcd34d; }
.status-compact.tone-err { color: #fca5a5; }
.status-compact.tone-muted { color: #9aa3ad; }

.preview-overlay {
  position: fixed;
  inset: 0;
  z-index: 9998;
  display: flex;
  box-sizing: border-box;
  padding: 6px;
  overflow: hidden;
  background: rgba(8, 10, 14, 0.96);
}

.preview-overlay-card {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px;
  border: 1px solid #2c3440;
  border-radius: 8px;
  background: #14171c;
}

.preview-overlay-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: 0 0 auto;
}

.preview-overlay-meta {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #8794a3;
  font-size: 10px;
}

.preview-overlay-close {
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid #4a5668;
  border-radius: 4px;
  background: #252b36;
  color: #c0ccd8;
  font-family: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}

.preview-overlay-close:hover {
  background: #343d4b;
  color: #fff;
}

.preview-overlay-stage {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}

.preview-overlay-figure {
  width: 100%;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  overflow: hidden;
}

.preview-overlay-img {
  flex: 0 1 auto;
  min-height: 0;
  display: block;
  width: auto;
  height: auto;
  max-width: 100%;
  /* 给下方按钮和间距留出固定空间，图片再大也不会把按钮挤出面板。 */
  max-height: calc(100% - 44px);
  object-fit: contain;
  border: 1px solid #3a4558;
  border-radius: 4px;
}

.preview-overlay-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  gap: 8px;
}

.receive-nav-actions {
  gap: 10px;
}

.history-nav-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid #5a4327;
  border-radius: 5px;
  background: #2a2015;
  color: #f0a35e;
  cursor: pointer;
}

.history-nav-btn:hover:not(:disabled) {
  background: #3a2b1c;
  border-color: #9a7340;
  color: #ffd39a;
}

.history-nav-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.history-nav-btn svg {
  display: block;
}

</style>
