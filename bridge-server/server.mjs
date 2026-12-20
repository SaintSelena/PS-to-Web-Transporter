import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---- Paths ----
const dataDir = path.resolve(process.env.BRIDGE_DATA_DIR || path.join(__dirname, "data"));
const latestTaskPath = path.join(dataDir, "latest-task.json");
const configPath = path.join(dataDir, "bridge-config.json");
const resultIdsPath = path.join(dataDir, "result-ids.json");
const resultQueuePath = path.join(dataDir, "result-queue.json");

const PORT = Number(process.env.BRIDGE_PORT || 19001);

// Photoshop UXP stores plugin data under %APPDATA%. Resolve the current
// installed plugin's wt-cache without hard-coding a PS version.
const findPluginCacheDir = () => {
  const appData = process.env.APPDATA;
  if (!appData) return "";
  const root = path.join(appData, "Adobe", "UXP", "PluginsStorage", "PHSP");
  try {
    for (const version of fs.readdirSync(root)) {
      for (const channel of ["Developer", "Plugins"]) {
        const candidate = path.join(root, version, channel, "com.pstransporter.plugin", "PluginData", "wt-cache");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch { /* ignore */ }
  return "";
};

const cacheInfo = () => {
  const dir = findPluginCacheDir();
  const stats = dir ? countCacheEntries(dir) : { files: 0, bytes: 0 };
  return { ok: true, path: dir, exists: Boolean(dir), files: stats.files, bytes: stats.bytes };
};

const countCacheEntries = (dir) => {
  let files = 0;
  let bytes = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const nested = countCacheEntries(full);
        files += nested.files;
        bytes += nested.bytes;
      } else {
        files++;
        try { bytes += fs.statSync(full).size; } catch {}
      }
    }
  } catch {}
  return { files, bytes };
};

// ---- Contract constants (v1.2.0 / protocol 1) ----
const BRIDGE_VERSION = "1.15.82";
const PROTOCOL_VERSION = 1;
const LEASE_MS = 30 * 1000;
const PROBE_TTL_MS = 30 * 1000;
const PRESENCE_ONLINE_MS = 15 * 1000;
const MAX_RESULTS = 10;
const MAX_RESULT_BYTES = 128 * 1024 * 1024;
// 40MB decoded image -> base64 ~53.3MB + JSON overhead; keep headroom for that.
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const RESULT_ID_TTL_MS = 5 * 60 * 1000;

fs.mkdirSync(dataDir, { recursive: true });

const bridgeLogPath = path.join(dataDir, "bridge.log");
const bridgeLog = (message) => {
  try {
    if (fs.existsSync(bridgeLogPath) && fs.statSync(bridgeLogPath).size > 1024 * 1024) {
      fs.writeFileSync(bridgeLogPath, "", "utf8");
    }
    fs.appendFileSync(bridgeLogPath, `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch { /* logging must never break the server */ }
};
bridgeLog(`[bridge] start pid=${process.pid} version=${BRIDGE_VERSION}`);
process.on("exit", (code) => {
  bridgeLog(`[bridge] exit code=${code}`);
});

// ---- Mode & token ----
let config = { bind: "local", token: "" };
try {
  if (fs.existsSync(configPath)) config = JSON.parse(fs.readFileSync(configPath, "utf8"));
} catch {
  config = { bind: "local", token: "" };
}

let bindMode = config.bind === "lan" ? "lan" : "local";
let token = String(config.token || "").trim();

const saveConfig = () => {
  try {
    fs.writeFileSync(configPath, JSON.stringify({ bind: bindMode, token }, null, 2), "utf8");
  } catch (error) {
    console.error("[bridge] save config failed:", error.message);
  }
};

if (bindMode === "lan" && !token) {
  token = crypto.randomBytes(24).toString("base64url");
}
saveConfig();

// ---- State ----
let shutdownRequested = false;
// 空闲自动退出：PS 面板开着时每 5 秒就有健康请求，不会被误杀；
// 一旦 PS 和网页都不再访问，空闲超过阈值就自行退出，避免常驻占端口。
const IDLE_EXIT_MINUTES = Math.max(1, Number(process.env.WT_BRIDGE_IDLE_MINUTES || 120));
let lastActivityMs = Date.now();

let latestTask = null;
try {
  if (fs.existsSync(latestTaskPath)) latestTask = JSON.parse(fs.readFileSync(latestTaskPath, "utf8"));
} catch {
  latestTask = null;
}
if (latestTask && latestTask.acked === undefined) latestTask.acked = false;

// LAN mode: one active claim with a 30s lease. Local mode: legacy per-consumer claims.
let taskClaim = null; // { consumer, token, expiresAt, acked }
let taskClaims = {}; // legacy local mode

// Result queue (persisted; A panel drains it)
let resultQueue = [];
try {
  if (fs.existsSync(resultQueuePath)) {
    const raw = JSON.parse(fs.readFileSync(resultQueuePath, "utf8"));
    if (Array.isArray(raw)) {
      resultQueue = raw.filter((item) => item && item.imageBase64).map((item) => ({
        ...item,
        bytes: Number(item.bytes) || Math.round((String(item.imageBase64).length * 3) / 4),
      }));
    }
  }
} catch {
  resultQueue = [];
}

// resultId dedupe (5 min window, persisted)
let resultIds = new Map();
try {
  if (fs.existsSync(resultIdsPath)) {
    const raw = JSON.parse(fs.readFileSync(resultIdsPath, "utf8"));
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && item.id) resultIds.set(String(item.id), Number(item.at) || 0);
      }
    }
  }
} catch {
  resultIds = new Map();
}

// Presence peers: clientId -> { clientId, hostname, ip, version, mode, browser, lastSeen }
const peers = new Map();
// Probes: probeId -> { probeId, createdAt, ackedAt, consumer }
const probes = new Map();

// ---- Helpers ----
const nowMs = () => Date.now();

const toEpoch = (value, fallback = nowMs()) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
};

const normalizeIp = (raw) => String(raw || "").replace(/^::ffff:/, "");

const isLoopback = (req) => {
  const ip = normalizeIp(req.socket?.remoteAddress);
  return ip === "127.0.0.1" || ip === "::1" || ip === "localhost";
};

const isLocalOriginAllowed = (origin) => {
  if (!origin || origin === "null") return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "plugin:" || parsed.protocol === "file:") return true;
    return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
};

const isAllowedHostHeader = (hostHeader) => {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return false;
  const hostname = raw.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname === "::1") return true;
  // Accept IPv4/IPv6 literals (LAN clients use an IP literal); reject DNS
  // names so a rebinding domain cannot masquerade as localhost.
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || /^[0-9a-f:]+$/i.test(hostname);
};

const checkRequestSource = (req, res) => {
  if (!isAllowedHostHeader(req.headers.host)) {
    bridgeLog(`[bridge] forbidden host=${String(req.headers.host || "")}`);
    sendJson(res, 403, { ok: false, error: "forbidden_host" });
    return false;
  }
  if (bindMode === "local") {
    const origin = String(req.headers.origin || "");
    if (!isLocalOriginAllowed(origin)) {
      bridgeLog(`[bridge] forbidden origin=${origin}`);
      sendJson(res, 403, { ok: false, error: "forbidden_origin" });
      return false;
    }
  }
  return true;
};

const sendJson = (res, statusCode, payload) => {
  const origin = String(res.req?.headers?.origin || "");
  const allowOrigin = bindMode === "local" && origin && isLocalOriginAllowed(origin)
    ? origin
    : "*";
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Bridge-Token",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload, null, 2));
};

const sendHtml = (res, html) => {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  });
  res.end(html);
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
      const err = new Error(`请求体超过 ${(MAX_REQUEST_BYTES / 1024 / 1024).toFixed(0)}MB 上限`);
      err.statusCode = 413;
      req.destroy();
      reject(err);
      return;
    }

    let raw = "";
    let totalBytes = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_REQUEST_BYTES) {
        settled = true;
        const err = new Error(`请求体超过 ${(MAX_REQUEST_BYTES / 1024 / 1024).toFixed(0)}MB 上限`);
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      if (!settled) resolve(raw);
    });
    req.on("error", (err) => {
      if (!settled) reject(err);
    });
  });

const normConsumer = (v) => String(v || "").trim().slice(0, 120);

const queueBytes = () => resultQueue.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);

const pruneResultIds = () => {
  const cutoff = nowMs() - RESULT_ID_TTL_MS;
  for (const [id, at] of resultIds) {
    if (!at || at < cutoff) resultIds.delete(id);
  }
};

const saveResultIds = () => {
  try {
    pruneResultIds();
    const rows = Array.from(resultIds, ([id, at]) => ({ id, at })).slice(-500);
    fs.writeFileSync(resultIdsPath, JSON.stringify(rows, null, 2), "utf8");
  } catch (error) {
    console.error("[bridge] save result ids failed:", error.message);
  }
};

const saveResultQueue = () => {
  try {
    const tmpPath = resultQueuePath + ".tmp";
    fs.writeFileSync(tmpPath, JSON.stringify(resultQueue), "utf8");
    fs.renameSync(tmpPath, resultQueuePath);
  } catch (error) {
    console.error("[bridge] save result queue failed:", error.message);
  }
};

const saveTask = () => {
  try {
    if (latestTask) fs.writeFileSync(latestTaskPath, JSON.stringify(latestTask, null, 2), "utf8");
    else if (fs.existsSync(latestTaskPath)) fs.unlinkSync(latestTaskPath);
  } catch (error) {
    console.error("[bridge] save task failed:", error.message);
  }
};

const lanUrls = () => {
  const urls = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      const family = entry.family;
      const isV4 = family === "IPv4" || family === 4;
      if (isV4 && !entry.internal) urls.push(`http://${entry.address}:${PORT}`);
    }
  }
  const score = (url) => {
    if (url.includes("://192.168.")) return 0;
    if (url.includes("://10.")) return 1;
    if (/:\/\/172\.(1[6-9]|2\d|3[01])\./.test(url)) return 2;
    return 3;
  };
  return urls.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
};

const connectionInfo = () => ({
  mode: bindMode,
  port: PORT,
  tokenRequired: bindMode === "lan",
  token: bindMode === "lan" ? token : "",
  lanUrls: lanUrls(),
});

// Auth: loopback always allowed; LAN mode requires X-Bridge-Token for remote requests.
const checkAuth = (req, res) => {
  if (bindMode !== "lan") return true;
  if (isLoopback(req)) return true;
  const provided = String(req.headers["x-bridge-token"] || "").trim();
  if (!provided) {
    bridgeLog(`[bridge] 401 missing_token path=${req.url}`);
    sendJson(res, 401, { ok: false, error: "unauthorized", reason: "missing_token" });
    return false;
  }
  if (provided !== token) {
    // 只记长度，不记令牌本身；用于区分"没带/带错/长度不符"
    bridgeLog(
      `[bridge] 403 invalid_token path=${req.url} providedLen=${provided.length} expectedLen=${token.length}`,
    );
    sendJson(res, 403, { ok: false, error: "unauthorized", reason: "invalid_token" });
    return false;
  }
  return true;
};

const requireLoopback = (req, res) => {
  if (isLoopback(req)) return true;
  bridgeLog(`[bridge] 403 loopback_only path=${req.url}`);
  sendJson(res, 403, { ok: false, error: "loopback_only" });
  return false;
};

const prunePeers = () => {
  const cutoff = nowMs() - 5 * 60 * 1000;
  for (const [id, peer] of peers) {
    if (!peer.lastSeen || peer.lastSeen < cutoff) peers.delete(id);
  }
};

const pruneProbes = () => {
  const cutoff = nowMs() - 2 * PROBE_TTL_MS;
  for (const [id, probe] of probes) {
    if (!probe.createdAt || probe.createdAt < cutoff) probes.delete(id);
  }
};

// ---- Info page ----
const infoPage = (mode) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>PS ↔ Web Transporter Bridge</title>
<style>body{font-family:Segoe UI,sans-serif;background:#111827;color:#e5eefc;padding:24px}
.card{max-width:680px;margin:0 auto;background:#1f2937;border:1px solid #334155;border-radius:12px;padding:18px}
.muted{color:#9fb2d1;font-size:13px}code{color:#7dd3fc}</style></head>
<body><div class="card"><h1>PS ↔ Web Transporter Bridge</h1>
<div class="muted">运行中 · 端口 ${PORT} · 模式 <code>${mode}</code> · 协议 v${PROTOCOL_VERSION} · 版本 ${BRIDGE_VERSION}</div>
<p class="muted">局域网模式下，远程访问需要 <code>X-Bridge-Token</code>。此页不展示任务内容。</p>
</div></body></html>`;

// ---- Server ----
const server = http.createServer(async (req, res) => {
  // 记录最近一次活动：任何请求（健康轮询、任务、结果、心跳）都会重置空闲计时
  lastActivityMs = nowMs();
  let url;
  try {
    url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  } catch {
    sendJson(res, 400, { ok: false, error: "bad_request_url" });
    return;
  }

  const isApi = url.pathname.startsWith("/api/");
  if (isApi && !checkRequestSource(req, res)) return;

  if (req.method === "OPTIONS") {
    const origin = String(req.headers.origin || "");
    const allowOrigin = bindMode === "local" && origin && isLocalOriginAllowed(origin)
      ? origin
      : "*";
    res.writeHead(204, {
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Bridge-Token",
      "Access-Control-Max-Age": "600",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && url.pathname === "/") {
    sendHtml(res, infoPage(bindMode));
    return;
  }

  if (url.pathname.startsWith("/api/") && !checkAuth(req, res)) return;

  // ---- Mode / connection info (loopback only) ----
  if (req.method === "GET" && url.pathname === "/api/connection-info") {
    if (!requireLoopback(req, res)) return;
    sendJson(res, 200, { ok: true, ...connectionInfo() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/mode") {
    if (!requireLoopback(req, res)) return;
    try {
      const payload = JSON.parse(String((await readBody(req)) || "{}"));
      const target = payload.mode === "lan" ? "lan" : "local";
      if (target === "lan" && !token) token = crypto.randomBytes(24).toString("base64url");
      bindMode = target;
      taskClaim = null;
      saveConfig();
      const info = connectionInfo();
      sendJson(res, 200, { ok: true, ...info });
      setTimeout(() => {
        try { server.closeAllConnections?.(); } catch {}
        server.close(() => {
          const host = bindMode === "lan" ? "0.0.0.0" : "127.0.0.1";
          server.listen(PORT, host, () => {
            console.log(`[bridge] listening on http://${host}:${PORT} (mode=${bindMode}, protocol=${PROTOCOL_VERSION})`);
          });
        });
      }, 120);
    } catch (error) {
      sendJson(res, Number(error?.statusCode) || 400, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  // ---- Health ----
  if (req.method === "GET" && url.pathname === "/api/health") {
    // 心跳簿里 PS 面板的签到（网页端据此判断"PS 面板在不在"）；
    // 放在 health 里返回，是因为 /api/peers 只允许本机访问，跨机时网页端读不到。
    const psPeer = peers.get("ps-panel");
    const psAgeMs = psPeer && psPeer.lastSeen ? nowMs() - psPeer.lastSeen : null;
    sendJson(res, 200, {
      ok: true,
      // 身份标识：客户端据此判断"对面是不是本软件"，避免端口被别的程序占用时发错数据
      app: "web-transporter",
      port: PORT,
      mode: bindMode,
      protocol: PROTOCOL_VERSION,
      version: BRIDGE_VERSION,
      tokenRequired: bindMode === "lan",
      serverTime: nowMs(),
      psOnline: psAgeMs !== null && psAgeMs <= PRESENCE_ONLINE_MS,
      psLastSeenMs: psAgeMs,
      hasTask: Boolean(latestTask && !latestTask.acked),
      hasResult: resultQueue.length > 0,
      queueDepth: resultQueue.length,
      queueBytes: queueBytes(),
      shuttingDown: shutdownRequested,
    });
    return;
  }

  // ---- Plugin cache management (loopback only) ----
  if (req.method === "GET" && url.pathname === "/api/cache-info") {
    if (!requireLoopback(req, res)) return;
    sendJson(res, 200, cacheInfo());
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/cache-open") {
    if (!requireLoopback(req, res)) return;
    const dir = findPluginCacheDir();
    if (!dir) {
      sendJson(res, 404, { ok: false, error: "cache_not_found" });
      return;
    }
    try {
      // `start` gives Explorer a fresh foreground window; detached
      // explorer.exe /e can open behind the browser on some Windows builds.
      const child = spawn("cmd.exe", ["/c", "start", "", "explorer.exe", dir], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("error", (error) => bridgeLog(`[cache] open failed: ${error.message}`));
      child.unref();
      bridgeLog(`[cache] open requested: ${dir}`);
      sendJson(res, 200, { ok: true, path: dir, opened: true });
    } catch (error) {
      bridgeLog(`[cache] open exception: ${error?.message || error}`);
      sendJson(res, 500, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/cache-clear") {
    if (!requireLoopback(req, res)) return;
    const dir = findPluginCacheDir();
    if (!dir) {
      sendJson(res, 404, { ok: false, error: "cache_not_found" });
      return;
    }
    let deleted = 0;
    let failure = 0;
    try {
      for (const name of fs.readdirSync(dir)) {
        try {
          fs.rmSync(path.join(dir, name), { recursive: true, force: true });
          deleted++;
        } catch {
          failure++;
        }
      }
      sendJson(res, 200, { ok: true, path: dir, deleted, failure });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  // ---- Shutdown (loopback only) ----
  if (req.method === "POST" && url.pathname === "/api/shutdown") {
    if (bindMode === "lan" && !requireLoopback(req, res)) return;
    shutdownRequested = true;
    console.log("[bridge] shutdown requested");
    bridgeLog("[bridge] shutdown requested");
    sendJson(res, 200, { ok: true, message: "Bridge server will exit shortly." });
    setTimeout(() => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 800).unref?.();
    }, 120);
    return;
  }

  // ---- PS → Web: Post task ----
  if (req.method === "POST" && url.pathname === "/api/tasks") {
    try {
      const payload = JSON.parse(String((await readBody(req)) || "{}"));
      latestTask = {
        taskId: String(payload.taskId || `task-${nowMs()}`),
        source: String(payload.source || "ps-plugin"),
        createdAt: toEpoch(payload.createdAt),
        prompt: String(payload.prompt || ""),
        imageBase64: String(payload.imageBase64 || ""),
        imageMimeType: String(payload.imageMimeType || "image/png"),
        imageName: String(payload.imageName || ""),
        imageWidth: Number(payload.imageWidth || 0),
        imageHeight: Number(payload.imageHeight || 0),
        selection: payload.selection || null,
        acked: false,
      };
      taskClaim = null;
      taskClaims = {};
      saveTask();
      console.log("[bridge] task received:", latestTask.taskId, "hasImage:", Boolean(latestTask.imageBase64));
      sendJson(res, 200, { ok: true, taskId: latestTask.taskId });
    } catch (error) {
      sendJson(res, Number(error?.statusCode) || 400, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  // ---- Web: Poll latest task ----
  if (req.method === "GET" && url.pathname === "/api/latest-task") {
    const consumerKey = normConsumer(url.searchParams.get("consumer"));
    if (!consumerKey) {
      sendJson(res, 400, { ok: false, error: "consumer_required" });
      return;
    }
    const shouldClaim = url.searchParams.get("claim") === "1";

    if (!latestTask || latestTask.acked) {
      sendJson(res, 200, { ok: true, task: null });
      return;
    }

    if (bindMode === "lan") {
      const now = nowMs();
      if (taskClaim && taskClaim.expiresAt > now) {
        // Active lease: do not hand out again until ack / expiry.
        sendJson(res, 200, { ok: true, task: null });
        return;
      }
      if (!shouldClaim) {
        sendJson(res, 200, { ok: true, task: latestTask });
        return;
      }
      taskClaim = {
        consumer: consumerKey,
        token: `c-${crypto.randomUUID()}`,
        expiresAt: now + LEASE_MS,
        acked: false,
      };
      sendJson(res, 200, {
        ok: true,
        task: latestTask,
        claimToken: taskClaim.token,
        leaseExpiresAt: taskClaim.expiresAt,
      });
      return;
    }

    // Local mode: legacy per-consumer claim, no lease.
    const claimedId = String(taskClaims?.[consumerKey]?.taskId || "").trim();
    if (claimedId && claimedId === String(latestTask.taskId || "").trim()) {
      sendJson(res, 200, { ok: true, task: null });
      return;
    }
    if (shouldClaim) {
      taskClaims[consumerKey] = { taskId: String(latestTask.taskId), claimedAt: new Date().toISOString() };
    }
    sendJson(res, 200, { ok: true, task: latestTask });
    return;
  }

  // ---- Web: Ack task (LAN lease) ----
  if (req.method === "POST" && url.pathname === "/api/task-ack") {
    try {
      const payload = JSON.parse(String((await readBody(req)) || "{}"));
      const taskId = String(payload.taskId || "");
      const claimToken = String(payload.claimToken || "");
      const status = payload.status === "failed" ? "failed" : "ok";

      if (bindMode !== "lan") {
        sendJson(res, 200, { ok: true, ignored: true });
        return;
      }
      if (!taskClaim || !latestTask || taskId !== latestTask.taskId || claimToken !== taskClaim.token) {
        sendJson(res, 409, { ok: false, error: "stale_claim" });
        return;
      }
      if (status === "failed") {
        taskClaim = null;
        sendJson(res, 200, { ok: true, status: "pending_again" });
        return;
      }
      taskClaim.acked = true;
      latestTask.acked = true;
      saveTask();
      sendJson(res, 200, { ok: true, status: "acked" });
    } catch (error) {
      sendJson(res, Number(error?.statusCode) || 400, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  // ---- Web → PS: Post result ----
  if (req.method === "POST" && url.pathname === "/api/result") {
    try {
      const payload = JSON.parse(String((await readBody(req)) || "{}"));
      const resultId = String(payload.resultId || `r-${crypto.randomUUID()}`);
      if (resultIds.has(resultId)) {
        sendJson(res, 200, { ok: true, duplicate: true, resultId });
        return;
      }

      const imageBase64 = String(payload.imageBase64 || "");
      const bytes = Math.round((imageBase64.length * 3) / 4);
      if (resultQueue.length >= MAX_RESULTS || queueBytes() + bytes > MAX_RESULT_BYTES) {
        res.setHeader("Retry-After", "2");
        sendJson(res, 503, {
          ok: false,
          error: "queue_full",
          queueDepth: resultQueue.length,
          queueBytes: queueBytes(),
        });
        return;
      }

      const entry = {
        resultId,
        taskId: String(payload.taskId || `result-${nowMs()}`),
        source: String(payload.source || "web"),
        createdAt: toEpoch(payload.createdAt),
        imageBase64,
        imageMimeType: String(payload.imageMimeType || "image/png"),
        imageName: String(payload.imageName || ""),
        imageWidth: Number(payload.imageWidth || 0),
        imageHeight: Number(payload.imageHeight || 0),
        displaySourceUrl: String(payload.displaySourceUrl || ""),
        bytes,
      };
      resultQueue.push(entry);
      resultIds.set(resultId, nowMs());
      saveResultIds();
      saveResultQueue();
      console.log("[bridge] result received:", entry.taskId, "name:", entry.imageName, "queue:", resultQueue.length);
      sendJson(res, 200, { ok: true, resultId, queueDepth: resultQueue.length });
    } catch (error) {
      sendJson(res, Number(error?.statusCode) || 400, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  // ---- PS: Poll latest result (queue) ----
  if (req.method === "GET" && url.pathname === "/api/latest-result") {
    const consumerKey = normConsumer(url.searchParams.get("consumer"));
    if (!consumerKey) {
      sendJson(res, 400, { ok: false, error: "consumer_required" });
      return;
    }
    const shouldClaim = url.searchParams.get("claim") === "1";
    const metaOnly = url.searchParams.get("meta") === "1";
    if (resultQueue.length === 0) {
      sendJson(res, 200, { ok: true, result: null, queueDepth: 0 });
      return;
    }
    const result = shouldClaim ? resultQueue.shift() : resultQueue[0];
    if (shouldClaim) saveResultQueue();
    const responseResult = metaOnly && result
      ? { ...result, imageBase64: "" }
      : result;
    sendJson(res, 200, { ok: true, result: responseResult, queueDepth: resultQueue.length });
    return;
  }

  // ---- Presence ----
  if (req.method === "POST" && url.pathname === "/api/presence") {
    try {
      const payload = JSON.parse(String((await readBody(req)) || "{}"));
      const clientId = normConsumer(payload.clientId);
      if (!clientId) {
        sendJson(res, 400, { ok: false, error: "client_id_required" });
        return;
      }
      peers.set(clientId, {
        clientId,
        hostname: String(payload.hostname || ""),
        ip: normalizeIp(req.socket?.remoteAddress),
        version: String(payload.version || ""),
        mode: String(payload.mode || ""),
        browser: String(payload.browser || ""),
        lastSeen: nowMs(),
      });
      prunePeers();
      sendJson(res, 200, { ok: true, serverTime: nowMs() });
    } catch (error) {
      sendJson(res, Number(error?.statusCode) || 400, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/peers") {
    if (!requireLoopback(req, res)) return;
    const now = nowMs();
    const list = Array.from(peers.values())
      .map((peer) => ({
        clientId: peer.clientId,
        hostname: peer.hostname,
        ip: peer.ip,
        version: peer.version,
        mode: peer.mode,
        browser: peer.browser,
        lastSeenMs: now - peer.lastSeen,
        online: now - peer.lastSeen <= PRESENCE_ONLINE_MS,
      }))
      .sort((a, b) => a.lastSeenMs - b.lastSeenMs);
    sendJson(res, 200, { ok: true, peers: list, serverTime: now });
    return;
  }

  // ---- Probe ----
  if (req.method === "POST" && url.pathname === "/api/probe") {
    if (!requireLoopback(req, res)) return;
    pruneProbes();
    const probe = {
      probeId: `p-${crypto.randomUUID()}`,
      createdAt: nowMs(),
      ackedAt: null,
      consumer: null,
    };
    probes.set(probe.probeId, probe);
    sendJson(res, 200, { ok: true, probeId: probe.probeId, createdAt: probe.createdAt });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/probe") {
    const consumerKey = normConsumer(url.searchParams.get("consumer"));
    if (!consumerKey) {
      sendJson(res, 400, { ok: false, error: "consumer_required" });
      return;
    }
    const now = nowMs();
    pruneProbes();
    let found = null;
    for (const probe of probes.values()) {
      if (probe.ackedAt) continue;
      if (now - probe.createdAt > PROBE_TTL_MS) continue;
      if (probe.consumer && probe.consumer !== consumerKey) continue;
      probe.consumer = consumerKey;
      found = probe;
      break;
    }
    if (!found) {
      sendJson(res, 200, { ok: true, probe: null });
      return;
    }
    // I-10: GET does not consume; TTL 30s; probe-ack is idempotent.
    sendJson(res, 200, { ok: true, probe: { probeId: found.probeId, createdAt: found.createdAt } });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/probe-ack") {
    try {
      const payload = JSON.parse(String((await readBody(req)) || "{}"));
      const probeId = String(payload.probeId || "");
      const probe = probes.get(probeId);
      if (!probe) {
        sendJson(res, 404, { ok: false, error: "probe_not_found" });
        return;
      }
      if (!probe.ackedAt) probe.ackedAt = nowMs();
      sendJson(res, 200, { ok: true, probeId, rttMs: probe.ackedAt - probe.createdAt });
    } catch (error) {
      sendJson(res, Number(error?.statusCode) || 400, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/probe-status") {
    if (!requireLoopback(req, res)) return;
    const probeId = String(url.searchParams.get("probeId") || "");
    const probe = probes.get(probeId);
    if (!probe) {
      sendJson(res, 404, { ok: false, error: "probe_not_found" });
      return;
    }
    const age = nowMs() - probe.createdAt;
    let status = "pending";
    if (probe.ackedAt) status = "acked";
    else if (age > PROBE_TTL_MS) status = "expired";
    sendJson(res, 200, {
      ok: true,
      status,
      rttMs: probe.ackedAt ? probe.ackedAt - probe.createdAt : null,
      ageMs: age,
    });
    return;
  }

  // 404
  sendJson(res, 404, { ok: false, error: "Not found" });
});

server.on("error", (error) => {
  bridgeLog("[bridge] server error: " + (error?.stack || error));
  console.error("[bridge] server error:", error);
});

server.on("clientError", (error, socket) => {
  try {
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  } catch { /* ignore */ }
  console.warn("[bridge] client error:", error?.message || error);
});

const startListening = () => {
  const host = bindMode === "lan" ? "0.0.0.0" : "127.0.0.1";
  server.once("error", (error) => {
    if (error && error.code === "EADDRINUSE") {
      bridgeLog(`[bridge] port ${PORT} busy (EADDRINUSE); another program may be using it`);
      console.error(`[bridge] port ${PORT} is already in use; exiting`);
      try {
        fs.writeFileSync(
          path.join(dataDir, "port-busy.json"),
          JSON.stringify({ port: PORT, at: Date.now(), reason: "EADDRINUSE" }, null, 2),
          "utf8",
        );
      } catch {}
      process.exit(2);
    }
    bridgeLog(`[bridge] listen error: ${error?.code || ""} ${error?.message || error}`);
    console.error("[bridge] listen error:", error?.message || error);
    process.exit(1);
  });
  server.listen(PORT, host, () => {
    console.log(
      `[bridge] listening on http://${host}:${PORT} (mode=${bindMode}, protocol=${PROTOCOL_VERSION}, tokenRequired=${bindMode === "lan"})`,
    );
    bridgeLog(`[bridge] listening http://${host}:${PORT} mode=${bindMode}`);
    if (bindMode === "lan") {
      for (const url of lanUrls()) console.log("[bridge] LAN url:", url);
    }
  });
};

startListening();

// 空闲自动退出：PS 面板开着时每 5 秒就有健康请求，不会被误杀；
// PS 和网页都不再访问、超过阈值后自行退出，避免常驻占端口。
setInterval(() => {
  if (shutdownRequested) return;
  const idleMs = nowMs() - lastActivityMs;
  if (idleMs >= IDLE_EXIT_MINUTES * 60 * 1000) {
    console.log(`[bridge] idle ${Math.round(idleMs / 60000)} min >= ${IDLE_EXIT_MINUTES} min, exiting`);
    bridgeLog(`[bridge] idle ${Math.round(idleMs / 60000)} min >= ${IDLE_EXIT_MINUTES} min, exiting`);
    shutdownRequested = true;
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800).unref?.();
  }
}, 60 * 1000).unref?.();
