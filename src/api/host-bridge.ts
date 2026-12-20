/**
 * PS Host Bridge API
 *
 * Handles (all via postMessage delegation from webview):
 * - Bridge lifecycle (launch/stop/health)
 * - Selection export → PNG base64 + clipboard + temp file
 * - Clipboard text read
 * - Smart object placement (delegated from webview result polling)
 * - Temp file management (auto-cleanup)
 *
 * Note: Bridge HTTP communication (tasks/results polling) is handled
 * directly by the webview via bridgeFetch(). Host only does UXP API ops.
 */

import { photoshop, uxp } from "../globals";

// ============================================================================
// Diagnostic callback — routes host-side logs to the webview panel log
// because console.log in UXP host is invisible to the user.
// ============================================================================

type DiagnosticLevel = "info" | "warn" | "error" | "success";

let _diagCallback: ((level: DiagnosticLevel, message: string) => void) | null = null;

export const setDiagnosticCallback = (cb: (level: DiagnosticLevel, message: string) => void): void => {
  _diagCallback = cb;
};

const sendDiagnostic = (level: DiagnosticLevel, ...args: any[]): void => {
  const message = args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  // Always log to console for UDT debug view (if available)
  const prefix = level === "error" ? "[桥接] ❌" : level === "warn" ? "[桥接] ⚠️" : "[桥接]";
  if (level === "error") console.error(prefix, message);
  else if (level === "warn") console.warn(prefix, message);
  else console.log(prefix, message);

  // Also send to webview panel so user can see it
  if (_diagCallback) {
    try { _diagCallback(level, message); } catch { /* best-effort */ }
  }
};
const DEFAULT_BRIDGE_PORT = 19001;
const BRIDGE_PORT_FILE = "bridge-port.json";
const BRIDGE_PORT_CANDIDATES = [19001, 19002, 19003, 19004, 19005];
let bridgePort = DEFAULT_BRIDGE_PORT;
let bridgePortLoaded = false;

const isValidBridgePort = (value: unknown): value is number => {
  const port = Number(value);
  return Number.isInteger(port) && BRIDGE_PORT_CANDIDATES.includes(port);
};

const getBridgeBaseUrl = (): string => `http://127.0.0.1:${bridgePort}`;

// ============================================================================
// Cache Management
// 三类缓存：PS 发出（psOut）/ 网页传来（webIn）/ 外部拖入或剪贴板（external）
// 每类独立目录、独立清理，便于"打开文件夹"和"清空缓存"
// ============================================================================

export type CacheCategory = "psOut" | "webIn" | "external";

const CACHE_ROOT_SUBDIR = "wt-cache";
const CACHE_SUBDIRS: Record<CacheCategory, string> = {
  psOut: "ps-out",
  webIn: "web-in",
  external: "external",
};
const LEGACY_TEMP_SUBDIR = "wt-temp-exports";

const CACHE_MAX_FILES = 30; // 每类最多 30 张
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 每类最多保留 7 天
const CACHE_MAX_BYTES = 500 * 1024 * 1024; // 每类最多 500MB

// 不勾选"传输前压缩"时的放行上限：超过就自动压缩，避免 Bridge 30MB 请求上限直接失败
export const MAX_UNCOMPRESSED_PNG_BYTES = 20 * 1024 * 1024;
export const COMPRESS_LONG_EDGE = 2048;
const AUTO_COMPRESS_EDGES = [2048, 1536, 1024];

let cacheRootDir: any = null;
const cacheDirMap: Partial<Record<CacheCategory, any>> = {};

const binaryFormat = (): number => (uxp as any)?.storage?.formats?.binary || 0;

const getCacheRootDir = async (): Promise<any> => {
  if (cacheRootDir) return cacheRootDir;
  try {
    const fs = (uxp as any)?.storage?.localFileSystem;
    if (!fs) return null;
    const dataFolder = await fs.getDataFolder();
    if (!dataFolder) return null;
    const entries = await dataFolder.getEntries();
    const existing = entries.find((e: any) => e.name === CACHE_ROOT_SUBDIR);
    cacheRootDir = existing && existing.isFolder
      ? existing
      : await dataFolder.createFolder(CACHE_ROOT_SUBDIR);
    return cacheRootDir;
  } catch {
    return null;
  }
};

// ---- 使用声明同意状态（落盘到插件数据目录，UXP 的 localStorage 不可靠） ----
const USAGE_FILE = "usage-accepted.json";

const getDataFolder = async (): Promise<any> => {
  try {
    const fs = (uxp as any)?.storage?.localFileSystem;
    if (!fs) return null;
    return await fs.getDataFolder();
  } catch {
    return null;
  }
};

export const readUsageAccepted = async (): Promise<boolean> => {
  try {
    const dataFolder = await getDataFolder();
    if (!dataFolder) return false;
    const entries = await dataFolder.getEntries();
    const file = entries.find((e: any) => e.name === USAGE_FILE && !e.isFolder);
    if (!file) return false;
    const data = await file.read();
    const text = typeof data === "string"
      ? data
      : new TextDecoder().decode(data as ArrayBuffer);
    const json = JSON.parse(text || "{}");
    return json && json.accepted === true;
  } catch {
    return false;
  }
};

export const writeUsageAccepted = async (): Promise<boolean> => {
  try {
    const dataFolder = await getDataFolder();
    if (!dataFolder) return false;
    const file = await dataFolder.createFile(USAGE_FILE, { overwrite: true });
    const text = JSON.stringify({ accepted: true, at: Date.now(), version: 1 });
    await file.write(text, { format: (uxp as any)?.storage?.formats?.utf8 || 0 });
    return true;
  } catch {
    return false;
  }
};

// ---- 桥接端口（可选备用端口 19002–19005）----
// 端口配置放在插件数据目录的 bridge-port.json。BridgeLauncher.exe 会从同一个
// UXP PluginData 目录读取它（只用于 19001 被其他程序占用时手动切换端口）。
export const readBridgePort = async (): Promise<number> => {
  if (bridgePortLoaded) return bridgePort;
  try {
    const dataFolder = await getDataFolder();
    if (dataFolder) {
      const entries = await dataFolder.getEntries();
      const file = entries.find((e: any) => e.name === BRIDGE_PORT_FILE && !e.isFolder);
      if (file) {
        const data = await file.read();
        const text = typeof data === "string"
          ? data
          : new TextDecoder().decode(data as ArrayBuffer);
        const json = JSON.parse(text || "{}");
        if (isValidBridgePort(json.port)) bridgePort = Number(json.port);
      }
    }
  } catch { /* fall back to default */ }
  bridgePortLoaded = true;
  return bridgePort;
};

export const writeBridgePort = async (port: number): Promise<boolean> => {
  if (!isValidBridgePort(port)) return false;
  try {
    const dataFolder = await getDataFolder();
    if (!dataFolder) return false;
    const file = await dataFolder.createFile(BRIDGE_PORT_FILE, { overwrite: true });
    const text = JSON.stringify({ port, at: Date.now() });
    await file.write(text, { format: (uxp as any)?.storage?.formats?.utf8 || 0 });
    bridgePort = Number(port);
    bridgePortLoaded = true;
    return true;
  } catch {
    return false;
  }
};

export const openExternalUrl = async (url: string, developerText = "打开下载或安装页面"): Promise<boolean> => {
  try {
    if (!/^https:\/\//i.test(url)) return false;
    const shell = (uxp as any)?.shell;
    if (!shell?.openExternal) return false;
    const result = await shell.openExternal(url, developerText);
    return result === "" || result === undefined || result === null;
  } catch {
    return false;
  }
};

export interface PickedManualImage {
  name: string;
  mimeType: string;
  dataUrl: string;
}

export interface PickManualImagesResult {
  ok: boolean;
  cancelled?: boolean;
  files?: PickedManualImage[];
  rejected?: number;
  unsupported?: boolean;
  error?: string;
}

// UXP WebView 不保证支持 HTML input[type=file]，改由宿主调用 UXP 原生文件选择器。
export const pickManualImages = async (): Promise<PickManualImagesResult> => {
  const fs = (uxp as any)?.storage?.localFileSystem;
  if (!fs || typeof fs.getFileForOpening !== "function") {
    return { ok: false, unsupported: true, error: "当前宿主不支持系统文件选择器" };
  }
  try {
    const selected = await fs.getFileForOpening({
      allowMultiple: true,
      types: ["png", "jpg", "jpeg", "webp", "bmp", "gif"],
    });
    if (!selected) return { ok: true, cancelled: true, files: [] };

    const list = Array.isArray(selected) ? selected : [selected];
    const files: PickedManualImage[] = [];
    let rejected = 0;
    for (const file of list) {
      try {
        const buffer = await file.read({ format: binaryFormat() }) as ArrayBuffer;
        const mimeType = detectRasterImageMime(buffer);
        if (!mimeType || !["image/png", "image/jpeg", "image/webp", "image/bmp", "image/gif"].includes(mimeType)) {
          rejected++;
          continue;
        }
        files.push({
          name: String(file?.name || "image"),
          mimeType,
          dataUrl: base64ToDataUrl(arrayBufferToBase64(buffer), mimeType),
        });
      } catch {
        rejected++;
      }
    }
    return { ok: true, files, rejected };
  } catch (err) {
    const message = String((err as Error)?.message || err || "打开文件选择器失败");
    if (/cancel/i.test(message)) return { ok: true, cancelled: true, files: [] };
    return { ok: false, error: message };
  }
};

const getCacheDir = async (category: CacheCategory): Promise<any> => {  if (cacheDirMap[category]) return cacheDirMap[category];
  try {
    const root = await getCacheRootDir();
    if (!root) return null;
    const sub = CACHE_SUBDIRS[category];
    const entries = await root.getEntries();
    const existing = entries.find((e: any) => e.name === sub);
    cacheDirMap[category] = existing && existing.isFolder
      ? existing
      : await root.createFolder(sub);
    return cacheDirMap[category];
  } catch {
    return null;
  }
};

const sanitizeFileName = (name: string): string => {
  const base = String(name || "image").replace(/[\\/:*?"<>|\r\n\t]/g, "_").trim();
  return (base.length > 0 ? base : "image").slice(-80);
};

const getEntrySize = async (entry: any): Promise<number> => {
  try {
    const meta = await entry.getMetadata();
    if (meta && typeof meta.size === "number" && meta.size >= 0) return meta.size;
  } catch {}
  try {
    const ab = await entry.read({ format: binaryFormat() });
    return (ab as ArrayBuffer).byteLength;
  } catch {
    return 0;
  }
};

export interface CacheCategoryStats {
  count: number;
  totalSizeMB: string;
  path: string;
}

const emptyStats = (): CacheCategoryStats => ({ count: 0, totalSizeMB: "0.00", path: "" });

export const getCacheStats = async (): Promise<Record<CacheCategory, CacheCategoryStats>> => {
  const result: Record<CacheCategory, CacheCategoryStats> = {
    psOut: emptyStats(),
    webIn: emptyStats(),
    external: emptyStats(),
  };
  for (const category of Object.keys(CACHE_SUBDIRS) as CacheCategory[]) {
    try {
      const dir = await getCacheDir(category);
      if (!dir) continue;
      const files = (await dir.getEntries()).filter((e: any) => !e.isFolder);
      let totalBytes = 0;
      for (const file of files) totalBytes += await getEntrySize(file);
      result[category] = {
        count: files.length,
        totalSizeMB: (totalBytes / (1024 * 1024)).toFixed(2),
        path: typeof dir.nativePath === "string" ? dir.nativePath : "",
      };
    } catch {
      // 单类统计失败不影响其他类
    }
  }
  return result;
};

export const cleanupCache = async (category: CacheCategory): Promise<{ deleted: number; remaining: number }> => {
  let deleted = 0;
  let remaining = 0;
  try {
    const dir = await getCacheDir(category);
    if (!dir) return { deleted: 0, remaining: 0 };

    const files = (await dir.getEntries()).filter((e: any) => !e.isFolder && typeof e.name === "string");
    const now = Date.now();
    const infos: Array<{ entry: any; size: number; mtime: number }> = [];
    for (const file of files) {
      let mtime = 0;
      try {
        const meta = await file.getMetadata();
        if (meta?.dateModified) mtime = new Date(meta.dateModified).getTime();
      } catch {}
      infos.push({ entry: file, size: await getEntrySize(file), mtime });
    }

    // 最旧的先删：过期 / 超数量 / 超体积，任一满足即删
    infos.sort((a, b) => a.mtime - b.mtime);
    let count = infos.length;
    let totalBytes = infos.reduce((sum, info) => sum + info.size, 0);

    for (const info of infos) {
      const expired = info.mtime > 0 && (now - info.mtime) > CACHE_MAX_AGE_MS;
      const overCount = count > CACHE_MAX_FILES;
      const overBytes = totalBytes > CACHE_MAX_BYTES;
      if (!expired && !overCount && !overBytes) break;
      try {
        await info.entry.delete();
        count--;
        totalBytes -= info.size;
        deleted++;
      } catch {
        // 删不掉就跳过本项，继续处理后面的
        count--;
        totalBytes -= info.size;
      }
    }

    remaining = count;
  } catch {
    // 清理失败不影响主流程
  }
  return { deleted, remaining };
};

export const clearCache = async (category: CacheCategory): Promise<{ deleted: number; failure: number }> => {
  let deleted = 0;
  let failure = 0;
  try {
    const dir = await getCacheDir(category);
    if (!dir) return { deleted: 0, failure: 0 };
    const files = (await dir.getEntries()).filter((e: any) => !e.isFolder);
    for (const file of files) {
      try {
        await file.delete();
        deleted++;
      } catch {
        failure++;
      }
    }
  } catch {
    // ignore
  }
  return { deleted, failure };
};

export const appendCacheFile = async (
  category: CacheCategory,
  base64: string,
  fileName: string,
): Promise<string | null> => {
  try {
    const dir = await getCacheDir(category);
    if (!dir) return null;
    // 统一命名：<类别>-<时间戳36>-<随机4>-<原文件名>.<扩展名>
    // 时间戳+随机数保证同名文件不互相覆盖；原文件名部分截断，避免超长路径
    const prefixMap: Record<CacheCategory, string> = { psOut: "ps", webIn: "web", external: "ext" };
    const extMatch = /\.(png|jpe?g|webp|bmp|gif)$/i.exec(fileName);
    const ext = extMatch ? extMatch[0].toLowerCase() : ".png";
    const base = sanitizeFileName(fileName)
      .replace(/\.(png|jpe?g|webp|bmp|gif)$/i, "")
      .slice(0, 60) || "image";
    // webIn：直接用统一命名（域名_时间戳.后缀），与网页面板、PS 图层名保持一致；
    // 其它类别仍带前缀，避免与历史文件混淆。
    const safeName = (category === "webIn" || category === "external")
      ? `${base}${ext}`
      : `${prefixMap[category]}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${base}${ext}`;
    const file = await dir.createFile(safeName, { overwrite: true });
    await file.write(base64ToArrayBuffer(base64), { format: binaryFormat() });
    await cleanupCache(category);
    return safeName;
  } catch {
    sendDiagnostic("warn", "[host] 缓存写入失败: " + category + " / " + fileName);
    return null;
  }
};

export const readCacheFileBase64 = async (
  category: CacheCategory,
  fileName: string,
): Promise<string | null> => {
  try {
    const dir = await getCacheDir(category);
    if (!dir) return null;
    let entry: any = null;
    try {
      entry = await dir.getEntry(fileName);
    } catch {
      entry = null;
    }
    if (!entry) {
      const entries = await dir.getEntries();
      entry = entries.find((e: any) => e.name === fileName && !e.isFolder) || null;
    }
    if (!entry) return null;
    const ab = await entry.read({ format: binaryFormat() });
    return arrayBufferToBase64(ab as ArrayBuffer);
  } catch {
    return null;
  }
};

export const openCacheFolder = async (
  category: CacheCategory,
): Promise<{ ok: boolean; path: string; error?: string }> => {
  try {
    const dir = await getCacheDir(category);
    if (!dir || typeof dir.nativePath !== "string" || !dir.nativePath) {
      return { ok: false, path: "", error: "缓存目录不可用" };
    }
    await (uxp as any).shell.openPath(dir.nativePath);
    return { ok: true, path: dir.nativePath };
  } catch (err) {
    return { ok: false, path: "", error: (err as Error)?.message || "打开文件夹失败" };
  }
};

export const openCacheRootFolder = async (): Promise<{ ok: boolean; path: string; error?: string }> => {
  try {
    const root = await getCacheRootDir();
    if (!root || typeof root.nativePath !== "string" || !root.nativePath) {
      return { ok: false, path: "", error: "缓存根目录不可用" };
    }
    await (uxp as any).shell.openPath(root.nativePath);
    return { ok: true, path: root.nativePath };
  } catch (err) {
    return { ok: false, path: "", error: (err as Error)?.message || "打开缓存目录失败" };
  }
};

export const openSnapshotFolder = async (folderPath: string): Promise<{ ok: boolean; path: string; error?: string }> => {
  try {
    if (!folderPath) return { ok: false, path: "", error: "还没有导出过快照" };
    await (uxp as any).shell.openPath(folderPath);
    return { ok: true, path: folderPath };
  } catch (err) {
    return { ok: false, path: "", error: (err as Error)?.message || "打开文件夹失败" };
  }
};

export const clearAllCaches = async (): Promise<{ deleted: number; failure: number }> => {
  let deleted = 0;
  let failure = 0;
  for (const category of ["psOut", "webIn", "external"] as CacheCategory[]) {
    const result = await clearCache(category);
    deleted += result.deleted;
    failure += result.failure;
  }
  // Snapshot exports live under wt-cache/snapshots. Clear only this default
  // location; Assets folders beside user documents are never touched.
  try {
    const root = await getCacheRootDir();
    const snapshotDir = root
      ? (await root.getEntries()).find((e: any) => e.name === "snapshots" && e.isFolder)
      : null;
    if (snapshotDir) {
      for (const entry of await snapshotDir.getEntries()) {
        try { await entry.delete(); deleted++; } catch { failure++; }
      }
    }
  } catch {
    failure++;
  }
  return { deleted, failure };
};

// 旧版 wt-temp-exports/ → 新版 wt-cache/ps-out/（尽力迁移，不删用户数据）
export const migrateLegacyCache = async (): Promise<{ moved: number }> => {
  let moved = 0;
  try {
    const fs = (uxp as any)?.storage?.localFileSystem;
    if (!fs) return { moved: 0 };
    const dataFolder = await fs.getDataFolder();
    if (!dataFolder) return { moved: 0 };
    const legacy = (await dataFolder.getEntries()).find(
      (e: any) => e.name === LEGACY_TEMP_SUBDIR && e.isFolder,
    );
    if (!legacy) return { moved: 0 };

    const target = await getCacheDir("psOut");
    if (!target) return { moved: 0 };

    for (const entry of await legacy.getEntries()) {
      if (entry.isFolder) continue;
      try {
        const ab = await entry.read({ format: binaryFormat() });
        const file = await target.createFile(entry.name, { overwrite: true });
        await file.write(ab, { format: binaryFormat() });
        await entry.delete();
        moved++;
      } catch {
        // 单个文件迁移失败就保留原文件
      }
    }

    try {
      const rest = await legacy.getEntries();
      if (rest.length === 0) await legacy.delete();
    } catch {}
  } catch {
    // 迁移失败不影响使用
  }
  return { moved };
};

// ============================================================================
// Helpers
// ============================================================================

const arrayBufferToBase64 = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
};

const base64ToArrayBuffer = (base64: string): ArrayBuffer => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
};

const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 12000;
const MAX_IMAGE_PIXELS = 64_000_000;

/**
 * 只放行真正的栅格图。SVG/HTML/损坏数据绝不能写进 .png 再交给 placeEvent，
 * 否则 Photoshop 原生解码器可能直接崩溃（BEX64），而不是抛 JS 异常。
 */
const detectRasterImageMime = (buffer: ArrayBuffer): string | null => {
  const b = new Uint8Array(buffer);
  if (b.length < 12) return null;
  const ascii = (offset: number, length: number): string => {
    let s = "";
    for (let i = 0; i < length; i++) s += String.fromCharCode(b[offset + i]);
    return s;
  };

  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  if (b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) ||
      (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a)) return "image/tiff";
  return null;
};

// ============================================================================
// Bridge Lifecycle
// ============================================================================

let bridgeStarting = false;
// 每次调用 launchBridge 自增；用于丢弃"上一次启动"迟到的结果
let launchAttempt = 0;

export const checkBridgeHealth = async (): Promise<boolean> => {
  await readBridgePort();
  try {
    const res = await fetch(`${getBridgeBaseUrl()}/api/health`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && data.ok);
  } catch {
    return false;
  }
};

export const launchBridge = async (): Promise<{ ok: boolean; alreadyRunning: boolean; error?: string }> => {
  // 注意：宿主（UXP）无法访问 127.0.0.1 的非标准端口，checkBridgeHealth 在宿主侧
  // 必然失败。连接状态一律以面板自己的健康轮询为准，这里只负责把启动器拉起来。
  // attempt 用来丢弃"上一次启动"迟到的结果（用户停止→重启时会出现两个 pending）。
  const attempt = ++launchAttempt;
  if (bridgeStarting) {
    bridgeStarting = false;
  }

  bridgeStarting = true;

  try {
    // Prefer the bridge-server bundled next to the installed plugin.
    // Dev/UDT loads dist/ (no bridge-server), so fall back to the known dev path.
    const devBridgeDir = ""; // 公开版不写死本机路径；如需用 UDT 开发，请改成你本机的 bridge-server 绝对路径（反斜杠需转义）
    let bridgeDir = devBridgeDir;
    try {
      const localFs = (uxp as any).storage?.localFileSystem;
      if (localFs?.getPluginFolder) {
        const pluginFolder = await localFs.getPluginFolder();
        const entry = pluginFolder?.getEntry
          ? await pluginFolder.getEntry("bridge-server").catch(() => null)
          : null;
        if (entry?.nativePath) bridgeDir = entry.nativePath;
      }
    } catch {
      // Keep dev fallback
    }
    sendDiagnostic("info", "[桥接] 目录: " + bridgeDir);

    // Try BridgeLauncher.exe only. Never auto-fallback to start-bridge.cmd:
    // if the user cancels the launcher permission, a second .cmd launch would
    // trigger another Windows/Photoshop confirmation and sometimes a console window.
    let launched = false;
    const launcherPath = `${bridgeDir}\\BridgeLauncher.exe`;
    try {
      // 注意：shell.openPath 会一直阻塞到用户处理完权限窗，宿主线程在此期间无法执行
      // 任何定时器；因此"等待权限确认"的提示交给面板侧（webview）发，不在这里做。
      await (uxp as any).shell.openPath(launcherPath, "桥接服务");
      if (attempt === launchAttempt) {
        sendDiagnostic("info", "[桥接] 桥接启动器已执行");
      }
      launched = true;
    } catch (e) {
      // 只有"当前这一次"启动才值得报错；上一次的迟到结果直接吞掉，避免误导
      if (attempt === launchAttempt) {
        sendDiagnostic("warn", "[桥接] 桥接启动器失败: " + ((e as Error)?.message || e));
      }
    }

    if (attempt !== launchAttempt) {
      // 上一次启动的迟到结果（用户已经停止并重启过），交给新的那次处理
      return { ok: true, alreadyRunning: false };
    }

    if (!launched) {
      bridgeStarting = false;
      return {
        ok: false,
        alreadyRunning: false,
        error: "启动器没能运行：权限窗可能被遮住或被关掉了。请点「停止桥接」→「启动桥接」重新申请一次；仍失败点「链路排查」并复制结果。",
      };
    }

    // 启动器已拉起即视为"本次启动动作完成"；是否真的连上由面板的健康轮询判断
    // （宿主无法访问 127.0.0.1:19001，在这里等只会误报"15 秒没连上"）。
    bridgeStarting = false;
    return { ok: true, alreadyRunning: false };
  } catch (err) {
    bridgeStarting = false;
    return {
      ok: false,
      alreadyRunning: false,
      error: "桥接启动异常: " + ((err as Error)?.message || err),
    };
  }
};

export const shutdownBridge = async (): Promise<void> => {
  await readBridgePort();
  try {
    await fetch(`${getBridgeBaseUrl()}/api/shutdown`, {
      method: "POST",
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Bridge might already be down
  }
};

// ============================================================================
// Bridge startup diagnostics (read-only; never starts/stops Bridge)
// ============================================================================

export type BridgeDiagStatus = "ok" | "warn" | "error" | "info";

export interface BridgeDiagCheck {
  id: string;
  label: string;
  status: BridgeDiagStatus;
  detail: string;
}

const diagFileExists = async (fs: any, filePath: string): Promise<boolean> => {
  try {
    const entry = await getEntryForPath(fs, filePath);
    if (!entry) return false;
    await entry.getMetadata();
    return true;
  } catch {
    return false;
  }
};

const getEntryForPath = async (fs: any, targetPath: string): Promise<any> => {
  if (!fs) return null;
  if (typeof fs.getEntryWithUrl === "function") {
    try { return await fs.getEntryWithUrl(targetPath); } catch { /* try file: scheme */ }
    try { return await fs.getEntryWithUrl("file:/" + targetPath.replace(/^[/\\]+/, "")); } catch { return null; }
  }
  if (typeof fs.getFileForPath === "function") {
    try { return await fs.getFileForPath(targetPath); } catch { return null; }
  }
  return null;
};

const diagReadText = async (fs: any, filePath: string): Promise<string> => {
  try {
    const file = await getEntryForPath(fs, filePath);
    if (!file) return "";
    const data = await file.read({ format: (uxp as any)?.storage?.formats?.binary || 0 });
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
    try {
      return new TextDecoder("utf-8").decode(bytes);
    } catch {
      return Array.from(bytes).map((b) => String.fromCharCode(b)).join("");
    }
  } catch {
    return "";
  }
};

export const runBridgeDiagnostics = async (): Promise<{ checks: BridgeDiagCheck[] }> => {
  const checks: BridgeDiagCheck[] = [];
  const push = (id: string, label: string, status: BridgeDiagStatus, detail: string) => {
    checks.push({ id, label, status, detail });
  };

  const fs = (uxp as any)?.storage?.localFileSystem;
  if (!fs) {
    push("fs", "UXP 文件系统", "error", "UXP 文件系统不可用，无法排查。");
    return { checks };
  }

  let pluginFolder: any = null;
  let pluginPath = "";
  try {
    pluginFolder = await fs.getPluginFolder();
    pluginPath = pluginFolder?.nativePath || "";
    push("plugin", "插件目录", pluginPath ? "ok" : "error", pluginPath || "无法获取插件目录。");
  } catch (err) {
    push("plugin", "插件目录", "error", "无法获取插件目录：" + ((err as Error)?.message || err));
  }

  let bridgeDir = "";
  let bridgeSource: "installed" | "dev" | "none" = "none";
  try {
    const entry = pluginFolder?.getEntry
      ? await pluginFolder.getEntry("bridge-server").catch(() => null)
      : null;
    if (entry?.nativePath) {
      bridgeDir = entry.nativePath;
      bridgeSource = "installed";
    }
  } catch { /* ignore */ }

  // UDT loads dist/ and launches the dev bridge-server; report that accurately
  // instead of claiming the bundle is missing.
  if (!bridgeDir) {
    const devBridgeDir = ""; // 公开版不写死本机路径；如需用 UDT 开发，请改成你本机的 bridge-server 绝对路径（反斜杠需转义）
    if (
      /[\\/]dist[\\/]?$/i.test(pluginPath) ||
      (await diagFileExists(fs, `${devBridgeDir}\\server.mjs`))
    ) {
      bridgeDir = devBridgeDir;
      bridgeSource = "dev";
    }
  }

  if (bridgeDir) {
    push(
      "bundle",
      bridgeSource === "dev" ? "桥接目录（UDT 开发态）" : "内置桥接目录",
      bridgeSource === "dev" ? "warn" : "ok",
      bridgeSource === "dev"
        ? `${bridgeDir}；当前是 UDT 开发态，不是最终 manual ZIP 安装目录。`
        : bridgeDir,
    );
    const required = [
      ["server.mjs", "server.mjs"],
      ["BridgeLauncher.exe", "BridgeLauncher.exe"],
      ["start-bridge.cmd", "start-bridge.cmd"],
    ];
    for (const [fileName, label] of required) {
      const exists = await diagFileExists(fs, `${bridgeDir}\\${fileName}`);
      push(
        "file-" + fileName,
        label,
        exists ? "ok" : (bridgeSource === "dev" ? "warn" : "error"),
        exists
          ? `${bridgeDir}\\${fileName}`
          : (bridgeSource === "dev"
              ? `${bridgeDir}\\${fileName} 未能通过 UXP 文件接口确认；UDT 开发态以启动器日志为准。`
              : `缺少 ${fileName}，安装包可能不完整。`),
      );
    }
  } else if (pluginPath && /[\\/]dist[\\/]?$/i.test(pluginPath)) {
    push(
      "bundle",
      "桥接目录（UDT 开发态）",
      "warn",
      "当前插件目录是 dist；bridge-server 不随 dist 打包，UDT 开发态预期使用开发目录，不能据此判断最终安装包缺少 bridge-server。",
    );
  } else {
    push(
      "bundle",
      "内置桥接目录",
      "error",
      "插件目录下没有 bridge-server，开发目录也不存在。若当前是旧 .ccx 安装，请改用包含 bridge-server 的 manual ZIP。",
    );
  }

  const nodeCandidates = [
    "C:\\Program Files\\Adobe\\Adobe Creative Cloud Experience\\libs\\node.exe",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Program Files (x86)\\nodejs\\node.exe",
  ];
  try {
    const pathValue = String((globalThis as any)?.process?.env?.PATH || "");
    for (const dir of pathValue.split(";")) {
      const trimmed = dir.trim();
      if (trimmed) nodeCandidates.push(`${trimmed}\\node.exe`);
    }
  } catch { /* ignore */ }

  const foundNode: string[] = [];
  for (const candidate of Array.from(new Set(nodeCandidates))) {
    if (await diagFileExists(fs, candidate)) foundNode.push(candidate);
  }

  let logPath = "%LOCALAPPDATA%\\PS-to-Web\\BridgeLauncher.log";
  try {
    const localAppData = String((globalThis as any)?.process?.env?.LOCALAPPDATA || "");
    if (localAppData) logPath = `${localAppData}\\PS-to-Web\\BridgeLauncher.log`;
  } catch { /* ignore */ }

  const logCandidates = [
    ...(bridgeDir ? [`${bridgeDir}\\BridgeLauncher.log`] : []),
    logPath,
  ];
  let logText = "";
  let readLogPath = "";
  for (const candidate of logCandidates) {
    const text = await diagReadText(fs, candidate);
    if (text) {
      logText = text;
      readLogPath = candidate;
      break;
    }
  }

  const loggedNodeMatch =
    logText.match(/node resolved(?: from PATH)?:\s*(.+)/i) ||
    logText.match(/node path:\s*(.+)/i);
  const loggedNode = loggedNodeMatch ? loggedNodeMatch[1].trim() : "";
  const logSaysNodeMissing = /node executable missing/i.test(logText);

  if (foundNode.length) {
    push("node", "Node.js 运行时", "ok", foundNode.join("；"));
  } else if (loggedNode) {
    push("node", "Node.js 运行时", "ok", `启动器日志确认：${loggedNode}`);
  } else if (logSaysNodeMissing) {
    push("node", "Node.js 运行时", "error", "启动器日志显示找不到 node.exe；请安装 Node.js LTS。");
  } else {
    push(
      "node",
      "Node.js 运行时",
      "warn",
      "UXP 无法直接确认 Node.js；启动器日志尚未记录到 node 路径。先启动一次桥接后重试，或检查 Node.js 是否安装。",
    );
  }

  await readBridgePort();
  let healthOk = false;
  let healthDetail = `未检测到桥接响应。可能未启动、端口 ${bridgePort} 被占用，或被权限/安全软件拦截。`;
  try {
    const res = await fetch(`${getBridgeBaseUrl()}/api/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const data: any = await res.json().catch(() => ({}));
      healthOk = true;
      healthDetail = `桥接已响应：version=${data.version || "?"}，mode=${data.mode || "?"}`;
    }
  } catch { /* keep default */ }
  push("health", "桥接响应", healthOk ? "ok" : "warn", healthDetail);

  push(
    "log",
    "启动器日志",
    readLogPath ? "ok" : "info",
    readLogPath || logPath,
  );

  push(
    "permission",
    "权限 / 安全软件",
    "info",
    "无法自动判断。若 Node 和文件都存在但仍启动失败，请检查 Photoshop 权限弹窗、杀毒软件/EDR 是否拦截 BridgeLauncher.exe。",
  );

  return { checks };
};

// ============================================================================
// Selection Export
// ============================================================================

export interface SelectionExportResult {
  base64: string;
  mimeType: string;
  name: string;
  width: number;
  height: number;
  selection: { left: number; top: number; right: number; bottom: number; width: number; height: number } | null;
  autoCompressed: boolean;
  compressApplied: boolean;
  oversize: boolean;
}

export interface ExportSelectionOptions {
  compress?: boolean;
  /** "current" = only the active layer; "merged" (default) = flattened visible result. */
  layerMode?: "current" | "merged";
  /** Snapshot export: do not overwrite the system clipboard. */
  skipClipboard?: boolean;
  /** Snapshot export: do not append to the psOut cache. */
  skipCache?: boolean;
}

export const exportSelection = async (options: ExportSelectionOptions = {}): Promise<SelectionExportResult> => {
  const app = (photoshop as any).app;
  if (!app) {
    throw new Error("Photoshop API 不可用（photoshop.app 为空），请确认插件已正确加载到 Photoshop 中");
  }
  if (!app.activeDocument) {
    throw new Error("没有打开的文档，请先在 Photoshop 中打开或新建一个文档");
  }
  let result: SelectionExportResult | null = null;
  const currentLayerMode = options.layerMode === "current";

  await (photoshop as any).core.executeAsModal(async () => {
    const originalDoc = app.activeDocument;
    const fs = (photoshop as any).require
      ? (photoshop as any).require("fs")
      : (uxp as any).storage?.localFileSystem;

    if (!fs) {
      throw new Error("UXP 文件系统不可用");
    }

    // Get selection bounds
    let selectionBounds: { left: number; top: number; right: number; bottom: number; width: number; height: number } | null = null;

    try {
      const bounds = originalDoc.selection.bounds;
      const left = Math.round(Number(bounds.left) || 0);
      const top = Math.round(Number(bounds.top) || 0);
      const right = Math.round(Number(bounds.right) || 0);
      const bottom = Math.round(Number(bounds.bottom) || 0);
      if (right > left && bottom > top) {
        selectionBounds = {
          left, top, right, bottom,
          width: right - left,
          height: bottom - top,
        };
      }
    } catch {
      // No selection → export entire document
    }

    // Duplicate and prepare
    const duplicateDoc = await originalDoc.duplicate("wt_temp_export");

    try {
      if (currentLayerMode) {
        // 当前图层：只保留活动图层（含组）及其路径，保留透明背景。
        const target = duplicateDoc.activeLayers?.[0] || null;
        if (!target) throw new Error("当前没有可导出的图层");
        const targetPath = findLayerPath(duplicateDoc, Number(target.id));
        if (!targetPath) throw new Error("无法在临时文档中定位当前图层");
        await pruneToTarget(duplicateDoc, targetPath, 0);
      } else {
        // 合并图层：保持原有行为，复制文档后拼合可见图层。
        await duplicateDoc.flatten();
      }

      // Ensure 8-bit
      const bpc = Number(duplicateDoc.bitsPerChannel || 8);
      if (bpc !== 8) {
        await (photoshop as any).action.batchPlay(
          [{ _obj: "convertMode", _target: [{ _ref: "document", _enum: "ordinal", _value: "targetEnum" }], depth: 8 }],
          {},
        );
      }

      if (selectionBounds) {
        await duplicateDoc.crop({
          left: selectionBounds.left,
          top: selectionBounds.top,
          right: selectionBounds.right,
          bottom: selectionBounds.bottom,
        });
      }

      if (currentLayerMode) {
        // 当前图层没有选区时，按图层内容裁掉透明边缘；有选区时也在选区范围内
        // 去掉透明留白。所有裁剪都发生在临时文档上。
        try {
          await (photoshop as any).action.batchPlay([
            {
              _obj: "trim",
              trimBasedOn: { _enum: "trimBasedOn", _value: "transparency" },
              top: true,
              left: true,
              bottom: true,
              right: true,
            },
          ], {});
        } catch { /* fully opaque or no pixels */ }
      }

      // 尺寸策略：
      //  - 勾选"传输前压缩" → 长边缩到 2048
      //  - 不勾选 → 原尺寸；但单张 PNG 超过 20MB 时自动逐级压缩，避免 Bridge 30MB 请求上限失败
      const docW = Math.round(Number(duplicateDoc.width) || 1);
      const docH = Math.round(Number(duplicateDoc.height) || 1);
      let exportW = docW;
      let exportH = docH;
      let autoCompressed = false;

      const resizeDoc = async (longEdge: number): Promise<{ w: number; h: number }> => {
        const curW = Math.max(1, Math.round(Number(duplicateDoc.width) || 1));
        const curH = Math.max(1, Math.round(Number(duplicateDoc.height) || 1));
        const scale = Math.min(1, longEdge / Math.max(curW, curH));
        if (scale >= 0.999) return { w: curW, h: curH };
        const w = Math.max(1, Math.round(curW * scale));
        const h = Math.max(1, Math.round(curH * scale));
        await (photoshop as any).action.batchPlay(
          [{
            _obj: "imageSize",
            width: { _unit: "pixelsUnit", _value: w },
            height: { _unit: "pixelsUnit", _value: h },
            resampleMethod: { _enum: "resampleMethodType", _value: "bicubicSharper" },
            constrainProportions: true,
          }],
          {},
        );
        return { w, h };
      };

      if (options.compress) {
        const resized = await resizeDoc(COMPRESS_LONG_EDGE);
        exportW = resized.w;
        exportH = resized.h;
        if (exportW !== docW || exportH !== docH) {
          sendDiagnostic("info", "[host] 已按选项压缩: " + docW + "x" + docH + " → " + exportW + "x" + exportH);
        }
      }

      const tempFolder = await fs.getTemporaryFolder();
      const tempFile = await tempFolder.createFile("wt_export.png", { overwrite: true });
      const saveToken = await fs.createSessionToken(tempFile);

      const savePng = async (): Promise<ArrayBuffer> => {
        await (photoshop as any).action.batchPlay(
          [
            {
              _obj: "save",
              as: { _obj: "PNGFormat", method: { _enum: "PNGMethod", _value: "quick" }, transparency: true },
              in: { _path: saveToken, _kind: "local" },
              documentID: duplicateDoc.id,
              lowerCase: true,
              saveStage: { _enum: "saveStageType", _value: "saveStageOS" },
            },
          ],
          {},
        );
        return await tempFile.read({ format: (uxp as any).storage?.formats?.binary || 0 });
      };

      let arrayBuffer = await savePng();

      if (!options.compress && arrayBuffer.byteLength > MAX_UNCOMPRESSED_PNG_BYTES) {
        for (const edge of AUTO_COMPRESS_EDGES) {
          if (arrayBuffer.byteLength <= MAX_UNCOMPRESSED_PNG_BYTES) break;
          const resized = await resizeDoc(edge);
          exportW = resized.w;
          exportH = resized.h;
          arrayBuffer = await savePng();
          autoCompressed = true;
        }
        sendDiagnostic(
          "warn",
          "[host] 图片超过 " + (MAX_UNCOMPRESSED_PNG_BYTES / (1024 * 1024)).toFixed(0) + "MB，已自动压缩为 "
            + exportW + "x" + exportH + "（" + (arrayBuffer.byteLength / (1024 * 1024)).toFixed(2) + "MB）",
        );
      }

      const finalBytes = arrayBuffer.byteLength;
      const oversize = finalBytes > MAX_UNCOMPRESSED_PNG_BYTES;

      // Copy the final-size content to system clipboard as a real PNG image
      // (必须在最终尺寸确定后再拷贝，否则剪贴板会留下未压缩的大图)
      if (!options.skipClipboard) {
        try {
          await (photoshop as any).action.batchPlay([{ _obj: "copy" }], {});
        } catch {
          // Clipboard copy is best-effort; don't fail the export for this
        }
      }

      const base64 = arrayBufferToBase64(arrayBuffer);
      const fileName = `ps-selection-${Date.now()}.png`;
      result = {
        base64,
        mimeType: "image/png",
        name: fileName,
        width: exportW,
        height: exportH,
        selection: selectionBounds,
        autoCompressed,
        compressApplied: Boolean(options.compress) || autoCompressed,
        oversize,
      };
    } finally {
      // Close the duplicate without saving
      try { await duplicateDoc.close((photoshop as any).SaveOptions?.DONOTSAVECHANGES || 2); } catch {}
    }
  }, { commandName: "Export Selection" });

  // 缓存写入放在 modal 之外，避免在大图导出时把文件 IO 压在模态事务里
  if (result && !options.skipCache) {
    await appendCacheFile("psOut", result.base64, result.name);
  }

  if (!result) {
    throw new Error("导出选区失败");
  }
  return result;
};

// ============================================================================
// Snapshot Export
// ============================================================================

export type SnapshotDestination = "default" | "document";

export interface SnapshotExportOptions {
  destination: SnapshotDestination;
  merge?: boolean;
}

export interface SnapshotExportResult {
  ok: boolean;
  path: string;
  folder: string;
  name: string;
  width: number;
  height: number;
  mode: "current-layer" | "merged";
}

const pad2 = (n: number): string => String(n).padStart(2, "0");
const snapshotStamp = (): string => {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
};

const getSnapshotDefaultDir = async (): Promise<any> => {
  const root = await getCacheRootDir();
  if (!root) throw new Error("缓存根目录不可用，无法导出快照");
  const entries = await root.getEntries();
  const existing = entries.find((e: any) => e.name === "snapshots" && e.isFolder);
  return existing || await root.createFolder("snapshots");
};

const getDocumentAssetsDir = async (doc: any): Promise<any> => {
  const docPath = String(doc?.path || "");
  if (!docPath) throw new Error("当前文档尚未保存，无法导出到当前文件旁边");
  const parent = docPath.replace(/[\\/][^\\/]+$/, "");
  if (!parent) throw new Error("无法获取当前文档所在文件夹");
  const fs = (uxp as any)?.storage?.localFileSystem;
  if (!fs) throw new Error("UXP 文件系统不可用");
  const parentFolder = await getEntryForPath(fs, parent);
  if (!parentFolder) throw new Error("无法打开当前文档所在文件夹");
  const docBase = sanitizeFileName(String(doc?.name || "untitled").replace(/\.[^.]+$/, "")).slice(0, 80) || "untitled";
  const assetsName = `${docBase}-assets`;
  const entries = await parentFolder.getEntries();
  const existing = entries.find((e: any) => e.name === assetsName && e.isFolder);
  return existing || await parentFolder.createFolder(assetsName);
};

const writeSnapshotFile = async (dir: any, name: string, data: ArrayBuffer): Promise<string> => {
  const file = await dir.createFile(name, { overwrite: true });
  await file.write(data, { format: binaryFormat() });
  return String(file.nativePath || name);
};

const findExportedPng = async (dir: any): Promise<any | null> => {
  const entries = await dir.getEntries();
  for (const entry of entries) {
    if (!entry.isFolder && /\.png$/i.test(entry.name)) return entry;
  }
  for (const entry of entries) {
    if (entry.isFolder) {
      const found = await findExportedPng(entry);
      if (found) return found;
    }
  }
  return null;
};

const exportCurrentLayerNative = async (doc: any, layerName: string, destination: any): Promise<{ buffer: ArrayBuffer; width: number; height: number }> => {
  const fs = (uxp as any)?.storage?.localFileSystem;
  if (!fs) throw new Error("UXP 文件系统不可用");
  const tempFolder = await fs.getTemporaryFolder();
  const exportDir = await tempFolder.createFolder("wt-snapshot-" + Date.now().toString(36));
  try {
    await (photoshop as any).core.executeAsModal(async () => {
      await (photoshop as any).action.batchPlay([
        {
          _obj: "exportSelectionAsFileTypePressed",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
          fileType: "png",
          quality: 32,
          metadata: 0,
          destFolder: exportDir.nativePath,
          sRGB: true,
          openWindow: false,
          documentID: doc.id,
        },
      ], { synchronousExecution: false, modalBehavior: "execute" });
    }, { commandName: "Export Snapshot" });

    const exported = await findExportedPng(exportDir);
    if (!exported) throw new Error("Photoshop 原生当前图层导出没有生成 PNG（备用方案未启用）");
    const buffer = await exported.read({ format: binaryFormat() });
    return {
      buffer: buffer as ArrayBuffer,
      width: Math.max(1, Math.round(Number(doc.width) || 1)),
      height: Math.max(1, Math.round(Number(doc.height) || 1)),
    };
  } finally {
    try {
      const leftovers = await exportDir.getEntries();
      for (const entry of leftovers) {
        try { await entry.delete(); } catch { /* ignore */ }
      }
      await exportDir.delete();
    } catch { /* ignore */ }
  }
};

const findLayerPath = (container: any, targetId: number, path: any[] = []): any[] | null => {
  const layers = Array.isArray(container?.layers) ? container.layers : [];
  for (const layer of layers) {
    if (Number(layer?.id) === targetId) return [...path, layer];
    if (Array.isArray(layer?.layers) && layer.layers.length) {
      const nested = findLayerPath(layer, targetId, [...path, layer]);
      if (nested) return nested;
    }
  }
  return null;
};

const pruneToTarget = async (container: any, path: any[], depth: number): Promise<void> => {
  const layers = Array.isArray(container?.layers) ? [...container.layers] : [];
  for (const layer of layers) {
    const keep = path[depth] && Number(layer?.id) === Number(path[depth].id);
    if (!keep) {
      try { await layer.delete(); } catch { /* temp document only */ }
      continue;
    }
    try { layer.visible = true; } catch { /* ignore */ }
    if (Array.isArray(layer.layers) && depth + 1 < path.length) {
      await pruneToTarget(layer, path, depth + 1);
    }
  }
};

// Fallback for current-layer export when Photoshop's native
// exportSelectionAsFileTypePressed produces no file. All pruning/flattening
// happens on a duplicate document; the user's document is never modified.
const getDocumentSelectionBounds = (doc: any): any | null => {
  try {
    const bounds = doc?.selection?.bounds;
    if (!bounds) return null;
    const left = Math.round(Number(bounds.left) || 0);
    const top = Math.round(Number(bounds.top) || 0);
    const right = Math.round(Number(bounds.right) || 0);
    const bottom = Math.round(Number(bounds.bottom) || 0);
    return right > left && bottom > top ? { left, top, right, bottom } : null;
  } catch {
    return null;
  }
};

const exportCurrentLayerFallback = async (doc: any, selectionBounds: any = null): Promise<{ buffer: ArrayBuffer; width: number; height: number }> => {
  const fs = (uxp as any)?.storage?.localFileSystem;
  if (!fs) throw new Error("UXP 文件系统不可用");
  return await (photoshop as any).core.executeAsModal(async () => {
    const duplicateDoc = await doc.duplicate("wt_snapshot_layer");
    try {
      const target = duplicateDoc.activeLayers?.[0] || null;
      if (!target) throw new Error("当前没有可导出的图层");
      const targetPath = findLayerPath(duplicateDoc, Number(target.id));
      if (!targetPath) throw new Error("无法在临时文档中定位当前图层");
      await pruneToTarget(duplicateDoc, targetPath, 0);

      // Do not flatten: flatten fills transparent pixels with white. The
      // duplicate already has only the target layer path, so PNG save can
      // preserve its alpha directly.
      if (selectionBounds) await duplicateDoc.crop(selectionBounds);
      // Quick Export of a layer trims transparent margins. Do the same so a
      // small opaque area does not produce a full-canvas transparent PNG.
      try {
        await (photoshop as any).action.batchPlay([
          {
            _obj: "trim",
            trimBasedOn: { _enum: "trimBasedOn", _value: "transparency" },
            top: true,
            left: true,
            bottom: true,
            right: true,
          },
        ], {});
      } catch { /* fully opaque or no pixels */ }

      const bpc = Number(duplicateDoc.bitsPerChannel || 8);
      if (bpc !== 8) {
        await (photoshop as any).action.batchPlay(
          [{ _obj: "convertMode", _target: [{ _ref: "document", _enum: "ordinal", _value: "targetEnum" }], depth: 8 }],
          {},
        );
      }

      const tempFolder = await fs.getTemporaryFolder();
      const tempFile = await tempFolder.createFile(`wt_snapshot_layer_${Date.now()}.png`, { overwrite: true });
      const token = await fs.createSessionToken(tempFile);
      await (photoshop as any).action.batchPlay([
        {
          _obj: "save",
          as: { _obj: "PNGFormat", method: { _enum: "PNGMethod", _value: "quick" }, transparency: true },
          in: { _path: token, _kind: "local" },
          documentID: duplicateDoc.id,
          lowerCase: true,
          saveStage: { _enum: "saveStageType", _value: "saveStageOS" },
        },
      ], {});
      const buffer = await tempFile.read({ format: binaryFormat() });
      try { await tempFile.delete(); } catch { /* ignore */ }
      return {
        buffer: buffer as ArrayBuffer,
        width: Math.max(1, Math.round(Number(duplicateDoc.width) || 1)),
        height: Math.max(1, Math.round(Number(duplicateDoc.height) || 1)),
      };
    } finally {
      try { await duplicateDoc.close((photoshop as any).SaveOptions?.DONOTSAVECHANGES || 2); } catch { /* ignore */ }
    }
  }, { commandName: "Export Snapshot Layer" });
};

export const exportSnapshot = async (options: SnapshotExportOptions): Promise<SnapshotExportResult> => {
  const app = (photoshop as any).app;
  if (!app?.activeDocument) throw new Error("没有打开的文档，无法导出快照");
  const doc = app.activeDocument;
  const activeLayer = doc.activeLayers?.[0] || null;
  const layerName = sanitizeFileName(String(activeLayer?.name || "当前图层")).slice(0, 60) || "当前图层";
  const docName = sanitizeFileName(String(doc.name || "untitled").replace(/\.[^.]+$/, "")).slice(0, 80) || "untitled";
  const fileName = `${docName}_${layerName}_${snapshotStamp()}.png`;
  const destinationDir = options.destination === "document"
    ? await getDocumentAssetsDir(doc)
    : await getSnapshotDefaultDir();

  // Windows 文件名/路径过长会直接创建失败；提前给出可操作的提示。
  const nativeDir = String(destinationDir?.nativePath || "");
  const fullPathLength = (nativeDir ? nativeDir.length + 1 : 0) + fileName.length;
  if (fileName.length > 200 || fullPathLength > 240) {
    throw new Error(
      "文件名太长，无法安全保存（Windows 路径上限）。请缩短文档名或当前图层名后重新导出；" +
        "建议两者合计不超过 60 个字符。" +
        "当前：文档名「" + String(doc.name || "") + "」，图层名「" + String(activeLayer?.name || "") + "」。",
    );
  }

  if (options.merge) {
    // Reuse the existing export chain: duplicate document → flatten → crop
    // selection → PNG. The original document is never modified, so there is
    // no merged layer to delete and nothing to undo on the user's document.
    const merged = await exportSelection({ compress: false, skipClipboard: true, skipCache: true });
    const buffer = base64ToArrayBuffer(merged.base64);
    const path = await writeSnapshotFile(destinationDir, fileName, buffer);
    return {
      ok: true,
      path,
      folder: String(destinationDir?.nativePath || ""),
      name: fileName,
      width: merged.width,
      height: merged.height,
      mode: "merged",
    };
  }

  // Always use the isolated duplicate path for "current layer". Photoshop's
  // native export command is inconsistent across builds (it either produces
  // no file or exports the whole document), so it is not used for correctness.
  const exported = await exportCurrentLayerFallback(doc, getDocumentSelectionBounds(doc));
  const path = await writeSnapshotFile(destinationDir, fileName, exported.buffer);
  return {
    ok: true,
    path,
    folder: String(destinationDir?.nativePath || ""),
    name: fileName,
    width: exported.width,
    height: exported.height,
    mode: "current-layer",
  };
};

// ============================================================================
// Smart Object Placement
// ============================================================================

const getActiveLayerId = (doc: any): number | null => {
  try {
    const layers = doc?.activeLayers;
    if (layers && layers.length > 0) {
      const id = Number(layers[0]?.id || 0);
      return id > 0 ? id : null;
    }
  } catch {}
  return null;
};

const resolveTargetLayerId = (doc: any): number | null => {
  const id = getActiveLayerId(doc);
  if (id && id > 0) return id;
  // Fallback: find first non-background layer
  try {
    const layers = doc?.layers;
    if (layers) {
      for (const layer of layers) {
        const lid = Number(layer?.id || 0);
        if (lid > 0 && !layer?.isBackgroundLayer) return lid;
      }
      // If only background layer, use it
      if (layers.length > 0) {
        const lid = Number(layers[0]?.id || 0);
        if (lid > 0) return lid;
      }
    }
  } catch {}
  return null;
};

interface PlacementSelectionInfo {
  hasRealSelection: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
  docW: number;
  docH: number;
}

const readPlacementSelection = (doc: any): PlacementSelectionInfo => {
  const docW = Math.max(1, Math.round(Number(doc?.width) || 1));
  const docH = Math.max(1, Math.round(Number(doc?.height) || 1));
  const info: PlacementSelectionInfo = {
    hasRealSelection: false,
    left: 0,
    top: 0,
    width: docW,
    height: docH,
    docW,
    docH,
  };
  try {
    const bounds = doc.selection.bounds;
    const left = Math.round(Number(bounds.left) || 0);
    const top = Math.round(Number(bounds.top) || 0);
    const right = Math.round(Number(bounds.right) || 0);
    const bottom = Math.round(Number(bounds.bottom) || 0);
    if (
      right > left && bottom > top &&
      !(left <= 1 && top <= 1 && Math.abs((right - left) - docW) <= 2 && Math.abs((bottom - top) - docH) <= 2)
    ) {
      info.hasRealSelection = true;
      info.left = left;
      info.top = top;
      info.width = right - left;
      info.height = bottom - top;
      sendDiagnostic("info", "[host] 检测到真实选区: " + info.width + "x" + info.height + " @ (" + left + "," + top + ")");
    } else {
      sendDiagnostic("info", "[host] 虚选区或无选区，使用居中模式 (doc=" + docW + "x" + docH + ")");
    }
  } catch {
    sendDiagnostic("info", "[host] 无法读取选区，使用居中模式");
  }
  return info;
};

const fitLayerInDoc = async (layer: any, info: PlacementSelectionInfo): Promise<void> => {
  const anchorTopLeft = (photoshop as any).constants?.AnchorPosition?.TOPLEFT || "TOPLEFT";
  const interpolation = (photoshop as any).constants?.InterpolationMethod?.BICUBICSHARPER || "BICUBICSHARPER";

  const bounds = layer.bounds;
  const lw = Math.round(Number(bounds?.right || 0) - Number(bounds?.left || 0));
  const lh = Math.round(Number(bounds?.bottom || 0) - Number(bounds?.top || 0));
  if (lw <= 0 || lh <= 0) return;

  if (info.hasRealSelection) {
    const scale = Math.min(info.width / lw, info.height / lh);
    const scalePct = Math.max(1, Math.round(scale * 10000) / 100);
    await layer.scale(scalePct, scalePct, anchorTopLeft, { interpolation });
    const nb = layer.bounds;
    const nw = Math.round(Number(nb?.right || 0) - Number(nb?.left || 0));
    const nh = Math.round(Number(nb?.bottom || 0) - Number(nb?.top || 0));
    const dx = info.left + Math.round((info.width - nw) / 2) - Math.round(Number(nb?.left || 0));
    const dy = info.top + Math.round((info.height - nh) / 2) - Math.round(Number(nb?.top || 0));
    if (dx !== 0 || dy !== 0) await layer.translate(dx, dy);
  } else {
    // 没有选区：等比适配画布（含放大，保证小图也能铺满画布）
    const scale = Math.min(info.docW / lw, info.docH / lh);
    if (Math.abs(scale - 1) > 0.001) {
      const scalePct = Math.max(1, Math.round(scale * 10000) / 100);
      await layer.scale(scalePct, scalePct, anchorTopLeft, { interpolation });
    }
    const nb = layer.bounds;
    const nw = Math.round(Number(nb?.right || 0) - Number(nb?.left || 0));
    const nh = Math.round(Number(nb?.bottom || 0) - Number(nb?.top || 0));
    const dx = Math.round((info.docW - nw) / 2) - Math.round(Number(nb?.left || 0));
    const dy = Math.round((info.docH - nh) / 2) - Math.round(Number(nb?.top || 0));
    if (dx !== 0 || dy !== 0) await layer.translate(dx, dy);
  }
  try {
    const fb = layer.bounds;
    const fw = Math.round(Number(fb?.right || 0) - Number(fb?.left || 0));
    const fh = Math.round(Number(fb?.bottom || 0) - Number(fb?.top || 0));
    sendDiagnostic(
      "info",
      "[host] 已适配" + (info.hasRealSelection ? "选区" : "画布") + "：图层 " + fw + "x" + fh,
    );
  } catch {}
};

const restoreSelection = async (info: PlacementSelectionInfo): Promise<void> => {
  if (!info.hasRealSelection) return;
  try {
    await (photoshop as any).action.batchPlay(
      [
        {
          _obj: "set",
          _target: [{ _ref: "channel", _property: "selection" }],
          to: {
            _obj: "rectangle",
            top: { _unit: "pixelsUnit", _value: info.top },
            left: { _unit: "pixelsUnit", _value: info.left },
            bottom: { _unit: "pixelsUnit", _value: info.top + info.height },
            right: { _unit: "pixelsUnit", _value: info.left + info.width },
          },
        },
      ],
      { synchronousExecution: true, historyStateSettings: { _enum: "historyStateSettings", _value: "never" } },
    );
    sendDiagnostic("info", "[host] 已恢复选区: " + info.width + "x" + info.height + " @ (" + info.left + "," + info.top + ")");
  } catch { /* best-effort */ }
};

export const placeImageAsSmartObject = async (base64: string, mimeType: string, imageName: string): Promise<{ layerId: number | null; imageName: string }> => {
  const app = (photoshop as any).app;
  if (!app.activeDocument) {
    throw new Error("没有打开的文档");
  }

  const fs = (photoshop as any).require
    ? (photoshop as any).require("fs")
    : (uxp as any).storage?.localFileSystem;

  if (!fs) {
    throw new Error("UXP 文件系统不可用");
  }

  let placedLayerId: number | null = null;

  // 在交给 Photoshop 原生 placeEvent 之前先做硬校验：
  // SVG/HTML/损坏数据写进 .png 再解码，可能让宿主直接崩溃（BEX64），JS try/catch 拦不住。
  if (String(mimeType || "").toLowerCase().includes("svg")) {
    throw new Error("SVG 不是栅格图，已拒绝置入");
  }
  let buffer: ArrayBuffer;
  try {
    buffer = base64ToArrayBuffer(base64);
  } catch {
    throw new Error("图片数据不是有效的 base64");
  }
  if (buffer.byteLength === 0) throw new Error("图片数据为空");
  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`图片过大（${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB，上限 40 MB）`);
  }
  const detectedMime = detectRasterImageMime(buffer);
  if (!detectedMime) {
    throw new Error("不支持的图片格式：仅接受 PNG/JPEG/WebP/GIF/BMP/TIFF（SVG 或损坏数据已拒绝）");
  }
  const extMap: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/bmp": "bmp",
    "image/tiff": "tiff",
  };
  const ext = extMap[detectedMime] || "png";

  await (photoshop as any).core.executeAsModal(async () => {
    const targetDoc = app.activeDocument;

    // Detect real selection (before deselect, which is needed to avoid clipping during placeEvent)
    const selInfo = readPlacementSelection(targetDoc);

    // Deselect to avoid clipping during placeEvent
    try { await targetDoc.selection.deselect(); } catch {}

    let tempFile: any = null;
    try {
      // Write temp file
      const tempFolder = await fs.getTemporaryFolder();
      tempFile = await tempFolder.createFile(`wt_place_${Date.now()}.${ext}`, { overwrite: true });
      await tempFile.write(buffer, { format: (uxp as any).storage?.formats?.binary || 0 });

      // Place as smart object (no history state — user can delete the layer if unwanted)
      const token = await fs.createSessionToken(tempFile);
      await (photoshop as any).action.batchPlay(
        [
          {
            _obj: "placeEvent",
            freeTransformCenterStyle: {
              _enum: "quadCenterState",
              _value: "QCSAverage",
            },
            null: { _path: token, _kind: "local" },
            offset: { _obj: "offset", horizontal: { _unit: "pixelsUnit", _value: 0 }, vertical: { _unit: "pixelsUnit", _value: 0 } },
            freeTransformState: { _enum: "freeTransformStateType", _value: "place" },
          },
        ],
        { synchronousExecution: true, historyStateSettings: { _enum: "historyStateSettings", _value: "never" } },
      );

      // Get placed layer
      const placedLayer = app.activeDocument?.activeLayers?.[0];
      if (placedLayer) {
        placedLayerId = Number(placedLayer.id || 0);
        // 图层名统一成与网页面板、缓存文件一致的名称，方便三处对照追溯
        try {
          if (imageName) {
            await (photoshop as any).action.batchPlay(
              [
                {
                  _obj: "set",
                  _target: [
                    { _ref: "layer", _id: placedLayer.id },
                    { _ref: "document", _id: app.activeDocument.id },
                  ],
                  to: { _obj: "layer", name: imageName },
                },
              ],
              { synchronousExecution: true },
            );
          }
        } catch {}
        sendDiagnostic("info", "[host] 置入完成, 图层 ID: " + (placedLayer.id || "?") + ", " + (selInfo.hasRealSelection ? "匹配选区" : "居中") + "模式");
        await fitLayerInDoc(placedLayer, selInfo);
      }
    } finally {
      // Always restore selection and remove the temp file, including failures.
      try { if (tempFile) await tempFile.delete(); } catch {}
      await restoreSelection(selInfo);
    }
  }, { commandName: "Place Bridge Image" });

  return { layerId: placedLayerId, imageName };
};

// ============================================================================
// Manual placement: from cache file / from native clipboard
// ============================================================================

export const placeImageFromCache = async (
  category: CacheCategory,
  cacheName: string,
  mimeType: string,
  imageName: string,
): Promise<{ layerId: number | null; imageName: string }> => {
  const base64 = await readCacheFileBase64(category, cacheName);
  if (!base64) throw new Error("缓存文件不存在或读取失败: " + cacheName);
  return placeImageAsSmartObject(base64, mimeType, imageName);
};

/**
 * 兜底路线：让 Photoshop 自己执行"粘贴"，再把新图层转成智能对象并套用置入规则。
 * 不依赖任何剪贴板读取 API；代价是拿不到原始字节，无法写入缓存。
 */
export const placeFromNativeClipboard = async (): Promise<{ layerId: number | null; imageName: string }> => {
  const app = (photoshop as any).app;
  if (!app?.activeDocument) throw new Error("没有打开的文档");

  let layerId: number | null = null;

  await (photoshop as any).core.executeAsModal(async () => {
    const doc = app.activeDocument;
    const beforeCount = Number(doc.layers?.length || 0);
    const beforeActiveId = Number(doc.activeLayers?.[0]?.id || 0);
    const selInfo = readPlacementSelection(doc);

    try {
      await (photoshop as any).action.batchPlay(
        [{ _obj: "paste" }],
        { synchronousExecution: true },
      );
    } catch (err) {
      throw new Error("PS 原生粘贴失败: " + ((err as Error)?.message || "未知错误"));
    }

    const afterCount = Number(app.activeDocument?.layers?.length || 0);
    const newLayer = app.activeDocument?.activeLayers?.[0];
    const newLayerId = Number(newLayer?.id || 0);
    const pasted = afterCount > beforeCount || (newLayerId > 0 && newLayerId !== beforeActiveId);
    if (!pasted || !newLayer) throw new Error("剪贴板里没有图片（未产生新图层）");

    // 原生粘贴已发生；在转智能对象前先检查结果图层尺寸，避免把超大图层继续送进原生转换。
    let boundsWidth = 0;
    let boundsHeight = 0;
    try {
      const b = newLayer.bounds;
      boundsWidth = Math.abs(Number(b?.right || 0) - Number(b?.left || 0));
      boundsHeight = Math.abs(Number(b?.bottom || 0) - Number(b?.top || 0));
    } catch {
      // 读不到 bounds 时不做尺寸判断，后续仍有 try/catch
    }
    if (boundsWidth > MAX_IMAGE_DIMENSION || boundsHeight > MAX_IMAGE_DIMENSION ||
        boundsWidth * boundsHeight > MAX_IMAGE_PIXELS) {
      try { await (photoshop as any).action.batchPlay([{ _obj: "delete", _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }] }], {}); } catch {}
      await restoreSelection(selInfo);
      throw new Error("剪贴板图片过大（上限 12000px / 6400 万像素），已取消置入");
    }

    try {
      await (photoshop as any).action.batchPlay(
        [{ _obj: "newPlacedLayer", _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }] }],
        { synchronousExecution: true, historyStateSettings: { _enum: "historyStateSettings", _value: "never" } },
      );
    } catch {
      // 不是图片（例如文本）时，撤销刚粘贴出来的图层，避免留下脏数据
      try { await (photoshop as any).action.batchPlay([{ _obj: "delete", _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }] }], {}); } catch {}
      await restoreSelection(selInfo);
      throw new Error("剪贴板内容不是图片或无法转智能对象");
    }

    const placedLayer = app.activeDocument?.activeLayers?.[0];
    if (placedLayer) {
      layerId = Number(placedLayer.id || 0);
      await fitLayerInDoc(placedLayer, selInfo);
    }
    await restoreSelection(selInfo);
  }, { commandName: "Place From Clipboard" });

  return { layerId, imageName: "clipboard-paste" };
};

// ============================================================================
// Quick selection check (lightweight, no export/duplicate/flatten)
// ============================================================================

export const checkSelection = async (): Promise<{
  hasDocument: boolean;
  hasRealSelection: boolean;
  selWidth?: number;
  selHeight?: number;
  selLeft?: number;
  selTop?: number;
}> => {
  const app = (window as any).require?.("photoshop")?.app || (globalThis as any).photoshop?.app;
  if (!app?.activeDocument) return { hasDocument: false, hasRealSelection: false };

  // Use mutable variable — executeAsModal may not propagate async callback return
  let selResult: {
    hasDocument: boolean;
    hasRealSelection: boolean;
    selWidth?: number;
    selHeight?: number;
    selLeft?: number;
    selTop?: number;
  } = { hasDocument: false, hasRealSelection: false };

  try {
    await (photoshop as any).core.executeAsModal(async () => {
      const doc = app.activeDocument;
      if (!doc) { selResult = { hasDocument: false, hasRealSelection: false }; return; }

      const docW = Math.round(Number(doc.width) || 1);
      const docH = Math.round(Number(doc.height) || 1);

      try {
        const bounds = doc.selection.bounds;
        const left = Math.round(Number(bounds.left) || 0);
        const top = Math.round(Number(bounds.top) || 0);
        const right = Math.round(Number(bounds.right) || 0);
        const bottom = Math.round(Number(bounds.bottom) || 0);

        if (right <= left || bottom <= top) {
          selResult = { hasDocument: true, hasRealSelection: false };
          return;
        }

        const w = right - left;
        const h = bottom - top;

        // Any non-degenerate selection is real for export purposes.
        // Full-canvas selection (Ctrl+A) is treated the same as a partial
        // selection — the user explicitly made it, no need for a confirm step.
        // (The virtual-selection check in placeImageAsSmartObject is separate
        // and handles the match-selection vs center decision for placement.)
        selResult = {
          hasDocument: true,
          hasRealSelection: true,
          selWidth: w,
          selHeight: h,
          selLeft: left,
          selTop: top,
        };
      } catch {
        selResult = { hasDocument: true, hasRealSelection: false };
      }
    }, { commandName: "Check Selection" });
  } catch {
    selResult = { hasDocument: true, hasRealSelection: false };
  }

  return selResult;
};

// ============================================================================
// Image to data URL
// ============================================================================

export const base64ToDataUrl = (base64: string, mimeType: string): string => {
  return `data:${mimeType || "image/png"};base64,${base64}`;
};
