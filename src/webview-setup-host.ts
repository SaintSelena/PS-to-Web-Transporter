/**
 * Webview Host Setup
 *
 * Creates the UXP webview element and handles postMessage dispatch
 * from the webview to host-side APIs.
 */

import {
  launchBridge,
  checkBridgeHealth,
  shutdownBridge,
  exportSelection,
  placeImageAsSmartObject,
  placeImageFromCache,
  placeFromNativeClipboard,
  checkSelection,
  base64ToDataUrl,
  getCacheStats,
  cleanupCache,
  migrateLegacyCache,
  appendCacheFile,
  clearCache,
  openCacheFolder,
  openCacheRootFolder,
  clearAllCaches,
  exportSnapshot,
  openSnapshotFolder,
  setDiagnosticCallback,
  runBridgeDiagnostics,
  readUsageAccepted,
  writeUsageAccepted,
  readBridgePort,
  writeBridgePort,
  openExternalUrl,
  pickManualImages,
  type CacheCategory,
} from "./api/host-bridge";

interface UXPHTMLWebViewElement extends HTMLElement {
  uxpAllowInspector: string;
  src: string;
  postMessage: (msg: any) => void;
}

// UDT Reload 后 WebView2 首次导航偶尔会超过 10 秒；放宽到 20 秒减少假超时。
const WEBVIEW_LOAD_TIMEOUT_MS = 20000;

let webviewElement: UXPHTMLWebViewElement | null = null;
let webviewHostCleanupFns: Array<() => void> = [];

const pushWebviewHostCleanup = (cleanup: (() => void) | null | undefined) => {
  if (typeof cleanup === "function") {
    webviewHostCleanupFns.push(cleanup);
  }
};

const cleanupWebviewHost = () => {
  const fns = webviewHostCleanupFns.splice(0, webviewHostCleanupFns.length);
  for (const fn of fns.reverse()) {
    try { fn(); } catch (e) { console.warn("cleanupWebviewHost fn failed", e); }
  }
  webviewElement = null;
};

// ---- postMessage Handler ----
const postToWebview = (msg: any) => {
  if (!webviewElement) {
    console.warn("[host] 无法发送消息到 webview: webviewElement 为 null, msg.type=" + (msg?.type || "unknown"));
    return;
  }
  try {
    webviewElement.postMessage(msg);
    console.log("[host] 已发送消息到 webview: " + msg.type);
  } catch (e) {
    console.warn("[host] postMessage to webview failed", e);
  }
};

// 面板显示/隐藏（来自宿主文档的 uxpcommand 信号）
export const notifyPanelVisibility = (visible: boolean): void => {
  postToWebview({ type: "wt-panel-visibility", visible });
};

const pushCacheStats = async (): Promise<void> => {
  try {
    const stats = await getCacheStats();
    postToWebview({ type: "wt-cache-stats", stats });
  } catch {
    // 统计失败不阻塞
  }
};

let receivedPlacementBusy = false;

const handleWebviewMessage = async (e: MessageEvent) => {
  // window.uxpHost.postMessage sends strings; parse if needed
  let msg = e.data;
  if (typeof msg === "string") {
    try { msg = JSON.parse(msg); } catch { return; }
  }
  if (!msg || typeof msg.type !== "string") return;

  console.log("[host] 收到消息:", msg.type, "requestId:", (msg as any).requestId || "",
    "imageBase64:", String((msg as any).imageBase64 || "").length,
    "dataUrl:", String((msg as any).dataUrl || "").length);
  switch (msg.type) {
    // ---- Bridge Lifecycle ----
    case "wt-launch-bridge": {
      console.log("[host] 开始启动桥接...");
      try {
        const result = await launchBridge();
        console.log("[host] 桥接启动结果:", JSON.stringify(result));
        // RPC response
        postToWebview({
          type: "wt-launch-bridge-result",
          requestId: (msg as any).requestId || "",
          result: { ok: result.ok, alreadyRunning: result.alreadyRunning, error: result.error || null },
        });
      } catch (err) {
        const errMsg = (err as Error)?.message || "桥接启动失败";
        console.error("[host] 桥接启动异常:", errMsg, err);
        postToWebview({
          type: "wt-launch-bridge-result",
          requestId: (msg as any).requestId || "",
          error: errMsg,
        });
      }
      break;
    }

    // ---- Panel readiness probe ----
    case "wt-focus-panel": {
      try { webviewElement?.focus(); } catch { /* ignore */ }
      break;
    }

    case "wt-get-bridge-port": {
      const port = await readBridgePort();
      postToWebview({
        type: "wt-bridge-port-result",
        requestId: (msg as any).requestId || "",
        ok: true,
        port,
      });
      break;
    }

    case "wt-set-bridge-port": {
      const requested = Number((msg as any).port);
      const ok = await writeBridgePort(requested);
      postToWebview({
        type: "wt-set-bridge-port-result",
        requestId: (msg as any).requestId || "",
        ok,
        port: ok ? requested : await readBridgePort(),
      });
      break;
    }

    case "wt-open-url": {
      const url = String((msg as any).url || "");
      await openExternalUrl(url, "打开下载或安装页面");
      break;
    }

    case "wt-run-bridge-diagnostics": {
      try {
        const result = await runBridgeDiagnostics();
        postToWebview({
          type: "wt-bridge-diagnostics-result",
          requestId: (msg as any).requestId || "",
          result,
        });
      } catch (err) {
        postToWebview({
          type: "wt-bridge-diagnostics-result",
          requestId: (msg as any).requestId || "",
          error: (err as Error)?.message || "排查失败",
        });
      }
      break;
    }

    // ---- Selection Export ----
    case "wt-export-selection": {
      console.log("[host] 开始导出选区...");
      try {
        const capture = await exportSelection({
          compress: Boolean((msg as any).compress),
          layerMode: (msg as any).layerMode === "current" ? "current" : "merged",
        });
        console.log("[host] 选区导出成功: 尺寸=" + capture.width + "x" + capture.height + ", base64长度=" + capture.base64.length);
        // Compute actual PNG file size from base64 (4 chars ≈ 3 bytes)
        const exportBytes = Math.round(capture.base64.length * 3 / 4);
        const exportSizeMB = (exportBytes / (1024 * 1024)).toFixed(2);
        const dataUrl = base64ToDataUrl(capture.base64, capture.mimeType);
        const stats = await getCacheStats();
        postToWebview({
          type: "wt-selection-image",
          dataUrl,
          fileName: capture.name,
          width: capture.width,
          height: capture.height,
          exportSizeMB,
          autoCompressed: capture.autoCompressed,
          compressApplied: capture.compressApplied,
          oversize: capture.oversize,
          cacheName: capture.name,
          cacheCount: stats.psOut.count,
          cacheSizeMB: stats.psOut.totalSizeMB,
          cachePath: stats.psOut.path,
        });
        await pushCacheStats();
      } catch (err) {
        const errMsg = (err as Error)?.message || "导出选区失败";
        console.error("[host] 选区导出异常:", errMsg, err);
        postToWebview({
          type: "wt-selection-image",
          dataUrl: "",
          error: errMsg,
        });
      }
      break;
    }

    // ---- Place received image from webview (image data arrives via Bridge polling in webview) ----
    case "wt-usage-get": {
      try {
        const accepted = await readUsageAccepted();
        postToWebview({ type: "wt-usage-status", accepted });
      } catch {
        postToWebview({ type: "wt-usage-status", accepted: false });
      }
      break;
    }

    case "wt-usage-accept": {
      try {
        const ok = await writeUsageAccepted();
        postToWebview({ type: "wt-usage-accepted", ok });
      } catch {
        postToWebview({ type: "wt-usage-accepted", ok: false });
      }
      break;
    }

    case "wt-place-received-image": {
      const imageBase64 = String(msg.imageBase64 || "");
      const imageMimeType = String(msg.imageMimeType || "image/png");
      const imageName = String(msg.imageName || "bridge-result.png");
      if (!imageBase64) {
        postToWebview({ type: "wt-receive-complete", ok: false, error: "图片数据为空" });
        break;
      }
      const shouldCache = (msg as any).cache !== false;
      // 网页传来的图先落档，再置入：即使并发被跳过或置入失败，缓存里也能找到原图。
      let cacheName: string | null = null;
      if (shouldCache) {
        cacheName = await appendCacheFile("webIn", imageBase64, imageName);
      }

      if (receivedPlacementBusy) {
        if (shouldCache) await pushCacheStats();
        postToWebview({
          type: "wt-receive-complete",
          ok: false,
          skipped: true,
          error: "上一张还在置入，这张已跳过（原图已存入缓存）",
        });
        break;
      }
      receivedPlacementBusy = true;
      try {
        const { layerId } = await placeImageAsSmartObject(imageBase64, imageMimeType, imageName);
        if (layerId) {
          postToWebview({ type: "wt-receive-complete", ok: true, layerId, imageName, cacheName });
        }
        if (shouldCache) await pushCacheStats();
      } catch (err) {
        if (shouldCache) await pushCacheStats();
        postToWebview({
          type: "wt-receive-complete",
          ok: false,
          error: (err as Error)?.message || "置入失败",
        });
      } finally {
        receivedPlacementBusy = false;
      }
      break;
    }

    // ---- Quick Selection Check (lightweight, no export) ----
    case "wt-check-selection": {
      try {
        const sel = await checkSelection();
        postToWebview({
          type: "wt-selection-check-result",
          requestId: (msg as any).requestId || "",
          hasDocument: sel.hasDocument,
          hasRealSelection: sel.hasRealSelection,
        });
      } catch (err) {
        postToWebview({
          type: "wt-selection-check-result",
          requestId: (msg as any).requestId || "",
          error: (err as Error)?.message || "选区检测失败",
        });
      }
      break;
    }

    // ---- Cache Management ----
    case "wt-get-cache-stats": {
      await pushCacheStats();
      break;
    }

    case "wt-open-cache-folder": {
      const category = String((msg as any).category || "psOut") as CacheCategory;
      const result = await openCacheFolder(category);
      postToWebview({
        type: "wt-cache-folder-result",
        requestId: (msg as any).requestId || "",
        category,
        ok: result.ok,
        path: result.path,
        error: result.error || "",
      });
      break;
    }

    case "wt-clear-cache": {
      const category = String((msg as any).category || "psOut") as CacheCategory;
      const result = await clearCache(category);
      await pushCacheStats();
      postToWebview({
        type: "wt-cache-cleared",
        requestId: (msg as any).requestId || "",
        category,
        deleted: result.deleted,
        failure: result.failure,
      });
      break;
    }

    case "wt-open-cache-root": {
      const result = await openCacheRootFolder();
      postToWebview({
        type: "wt-cache-root-result",
        requestId: (msg as any).requestId || "",
        ok: result.ok,
        path: result.path,
        error: result.error || "",
      });
      break;
    }

    case "wt-clear-all-caches": {
      const result = await clearAllCaches();
      await pushCacheStats();
      postToWebview({
        type: "wt-cache-all-cleared",
        requestId: (msg as any).requestId || "",
        deleted: result.deleted,
        failure: result.failure,
      });
      break;
    }

    case "wt-open-snapshot-folder": {
      const result = await openSnapshotFolder(String((msg as any).folder || ""));
      postToWebview({
        type: "wt-snapshot-folder-result",
        requestId: (msg as any).requestId || "",
        result,
      });
      break;
    }

    case "wt-export-snapshot": {
      try {
        const result = await exportSnapshot({
          destination: (msg as any).destination === "document" ? "document" : "default",
          merge: Boolean((msg as any).merge),
        });
        postToWebview({
          type: "wt-snapshot-result",
          requestId: (msg as any).requestId || "",
          result,
        });
      } catch (err) {
        postToWebview({
          type: "wt-snapshot-result",
          requestId: (msg as any).requestId || "",
          error: (err as Error)?.message || "导出快照失败",
        });
      }
      break;
    }

    // ---- Manual placement: external queue + clipboard ----
    case "wt-pick-manual-images": {
      try {
        const picked = await pickManualImages();
        postToWebview({
          type: "wt-manual-images-picked",
          requestId: (msg as any).requestId || "",
          ...picked,
        });
      } catch (err) {
        postToWebview({
          type: "wt-manual-images-picked",
          requestId: (msg as any).requestId || "",
          ok: false,
          error: (err as Error)?.message || "打开文件选择器失败",
        });
      }
      break;
    }

    case "wt-add-external-image": {
      const dataUrl = String((msg as any).dataUrl || "");
      const name = String((msg as any).name || "external.png");
      const match = dataUrl.match(/^data:(image\/[\w.+-]+);base64,(.+)$/);
      if (!match) {
        postToWebview({
          type: "wt-external-image-added",
          requestId: (msg as any).requestId || "",
          ok: false,
          error: "图片数据无效",
        });
        break;
      }
      const mimeType = match[1];
      const base64 = match[2];
      const cacheName = await appendCacheFile("external", base64, name);
      if (!cacheName) {
        postToWebview({
          type: "wt-external-image-added",
          requestId: (msg as any).requestId || "",
          ok: false,
          error: "写入外部缓存失败",
        });
        break;
      }
      await pushCacheStats();
      postToWebview({
        type: "wt-external-image-added",
        requestId: (msg as any).requestId || "",
        ok: true,
        cacheName,
        name,
        mimeType,
      });
      break;
    }

    case "wt-place-cache-image": {
      const category = String((msg as any).category || "external") as CacheCategory;
      const cacheName = String((msg as any).cacheName || "");
      const mimeType = String((msg as any).mimeType || "image/png");
      const imageName = String((msg as any).name || cacheName || "image");
      try {
        const placed = await placeImageFromCache(category, cacheName, mimeType, imageName);
        postToWebview({
          type: "wt-place-cache-result",
          requestId: (msg as any).requestId || "",
          ok: true,
          layerId: placed.layerId,
          name: imageName,
          index: Number((msg as any).index || 0),
          total: Number((msg as any).total || 0),
        });
      } catch (err) {
        postToWebview({
          type: "wt-place-cache-result",
          requestId: (msg as any).requestId || "",
          ok: false,
          name: imageName,
          index: Number((msg as any).index || 0),
          total: Number((msg as any).total || 0),
          error: (err as Error)?.message || "置入失败",
        });
      }
      break;
    }

    case "wt-place-clipboard-image": {
      const mode = String((msg as any).mode || "auto");
      const imageName = String((msg as any).imageName || `clipboard-${Date.now()}.png`);
      try {
        if (mode === "native") {
          // 兜底：Photoshop 原生粘贴 + 转智能对象（拿不到原始字节，无法缓存）
          const placed = await placeFromNativeClipboard();
          postToWebview({
            type: "wt-clipboard-place-result",
            requestId: (msg as any).requestId || "",
            ok: true,
            mode,
            layerId: placed.layerId,
            cached: false,
          });
          break;
        }

        const base64 = String((msg as any).imageBase64 || "");
        const mimeType = String((msg as any).imageMimeType || "image/png");
        if (!base64) throw new Error("没有拿到剪贴板图片");
        const cacheName = await appendCacheFile("external", base64, imageName);
        const placed = await placeImageAsSmartObject(base64, mimeType, imageName);
        await pushCacheStats();
        postToWebview({
          type: "wt-clipboard-place-result",
          requestId: (msg as any).requestId || "",
          ok: true,
          mode,
          layerId: placed.layerId,
          cacheName: cacheName || "",
          cached: Boolean(cacheName),
        });
      } catch (err) {
        console.error("[host] 剪贴板置入异常:", err);
        postToWebview({
          type: "wt-clipboard-place-result",
          requestId: (msg as any).requestId || "",
          ok: false,
          mode,
          error: (err as Error)?.message || String(err) || "剪贴板置入失败",
        });
      }
      break;
    }

    default:
      console.log("[host] unknown message type:", msg.type);
  }
};

// ---- Webview Init ----
export const webviewInitHost = (): Promise<void> => {
  cleanupWebviewHost();
  return new Promise((resolve, reject) => {
    let settled = false;
    const safeResolve = () => {
      if (!settled) { settled = true; resolve(); }
    };
    const safeReject = (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    };

    let webview = document.createElement("webview") as UXPHTMLWebViewElement;
    webview.className = "webview-ui";
    webview.id = "webview-main";
    webview.uxpAllowInspector = "true";
    webview.setAttribute("tabindex", "0");

    const origin =
      import.meta.env.VITE_BOLT_MODE === "dev"
        ? `http://localhost:${import.meta.env.VITE_BOLT_WEBVIEW_PORT}/?page=main`
        : "plugin:/webview-ui/main.html";

    const appElement = document.getElementById("app")!;
    webview = appElement.appendChild(webview) as UXPHTMLWebViewElement;
    webviewElement = webview;
    webview.style.width = "100%";
    webview.style.height = "100%";

    // Docked WebView2 occasionally paints only its initial height. Nudge the
    // element's layout after mount and after the async panel layout settles.
    const syncWebviewSize = () => {
      try {
        const height = appElement.clientHeight;
        const width = appElement.clientWidth;
        webview.style.width = width > 0 ? `${width}px` : "100%";
        webview.style.height = height > 0 ? `${height}px` : "100%";
        void webview.offsetHeight;
      } catch { /* ignore */ }
    };
    // UXP does not reliably recompute a 100%-height <webview> when the panel
    // is docked/undocked. Mirror the host panel's pixel size instead.
    let webviewResizeObserver: any = null;
    try {
      if (typeof (window as any).ResizeObserver === "function") {
        webviewResizeObserver = new (window as any).ResizeObserver(syncWebviewSize);
        webviewResizeObserver.observe(appElement);
      }
    } catch { /* ignore */ }
    window.addEventListener("resize", syncWebviewSize);
    window.setTimeout(syncWebviewSize, 80);
    window.setTimeout(syncWebviewSize, 400);
    pushWebviewHostCleanup(() => {
      window.removeEventListener("resize", syncWebviewSize);
      try { webviewResizeObserver?.disconnect?.(); } catch { /* ignore */ }
    });

    // Wire up host-bridge diagnostic → webview panel log
    setDiagnosticCallback((level, message) => {
      postToWebview({ type: "wt-diagnostic", level, message });
    });

    pushWebviewHostCleanup(() => {
      if (webview && webview.parentElement) {
        webview.remove();
      }
      webviewElement = null;
    });

    // WebView2 can swallow the first mouse click while the host panel gains focus.
    // Focus the webview after creation and on pointer entry so the first button
    // click is delivered instead of only focusing the panel.
    const focusWebview = () => {
      try { webview.focus(); } catch { /* ignore */ }
    };
    webview.addEventListener("pointerenter", focusWebview);
    webview.addEventListener("pointerdown", focusWebview);
    // Panel activation (after the PS permission dialog or panel reopen) also
    // needs the webview focused; otherwise the first button click only focuses.
    window.addEventListener("focus", focusWebview);
    pushWebviewHostCleanup(() => {
      webview.removeEventListener("pointerenter", focusWebview);
      webview.removeEventListener("pointerdown", focusWebview);
      window.removeEventListener("focus", focusWebview);
    });

    // ---- Listen for messages from webview ----
    // window.uxpHost.postMessage() from webview may fire on webview element,
    // on window, or on document — depending on UXP version. Listen on all.
    const messageHandler = (e: MessageEvent) => {
      handleWebviewMessage(e);
    };
    webview.addEventListener("message", messageHandler);
    webview.addEventListener("uxphostmessage", messageHandler);
    window.addEventListener("message", messageHandler);
    pushWebviewHostCleanup(() => {
      webview.removeEventListener("message", messageHandler);
      webview.removeEventListener("uxphostmessage", messageHandler);
      window.removeEventListener("message", messageHandler);
    });

    // ---- Start result polling when webview loads ----
    // Result polling has been moved to the webview (bridgeFetch with domains:all).
    // When the webview receives a result, it sends wt-place-received-image to host for placement.

    let loaded = false;
    const loadTimeout = setTimeout(() => {
      if (loaded || settled) return;
      loaded = true;
      safeReject(new Error(`Webview load timeout (${WEBVIEW_LOAD_TIMEOUT_MS}ms)`));
    }, WEBVIEW_LOAD_TIMEOUT_MS);
    pushWebviewHostCleanup(() => clearTimeout(loadTimeout));

    const onLoadStop = () => {
      if (loaded) return;
      loaded = true;
      clearTimeout(loadTimeout);

      // 迁移旧缓存目录 + 三类缓存清理，然后推送统计
      migrateLegacyCache()
        .then(async (migration) => {
          if (migration.moved > 0) {
            console.log("[host] 旧缓存迁移完成: " + migration.moved + " 个文件");
          }
          await Promise.all([
            cleanupCache("psOut"),
            cleanupCache("webIn"),
            cleanupCache("external"),
          ]);
          await pushCacheStats();
        })
        .catch((error) => console.warn("[host] 缓存初始化失败", error));

      // Result polling moved to webview — see wt-place-received-image handler

      // Check initial bridge health
      checkBridgeHealth().then((healthy) => {
        if (healthy) {
          postToWebview({ type: "wt-bridge-health", connected: true });
        }
      });

      safeResolve();
      window.setTimeout(focusWebview, 0);
    };
    webview.addEventListener("loadstop", onLoadStop);
    pushWebviewHostCleanup(() => {
      webview.removeEventListener("loadstop", onLoadStop);
    });
    // 等 loadstop 监听器挂好后再导航，避免 UDT Reload 时错过首次加载事件。
    webview.src = origin;
  });
};

export const disposeWebviewHost = () => {
  // Attempt graceful bridge shutdown before cleanup
  shutdownBridge().catch(() => {});
  cleanupWebviewHost();
};
