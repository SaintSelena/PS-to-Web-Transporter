<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

const webviewUI = import.meta.env.VITE_BOLT_WEBVIEW_UI === "true";
const webviewBootStatus = ref<"idle" | "loading" | "ready" | "failed">(
  webviewUI ? "idle" : "ready",
);
const webviewBootMessage = ref("");
let booted = false;
let booting = false;

const webviewPlaceholderText = computed(() => {
  if (webviewBootStatus.value === "failed") {
    return webviewBootMessage.value
      ? `面板没有加载成功：${webviewBootMessage.value}`
      : "面板没有加载成功，请重试。";
  }
  return "";
});

const bootWebview = () => {
  if (booted || booting || !webviewUI) return;
  booting = true;
  webviewBootStatus.value = "loading";
  webviewBootMessage.value = "";
  window.setTimeout(() => {
    void import("./webview-setup-host")
      .then(({ webviewInitHost }) => webviewInitHost())
      .then(() => {
        booted = true;
        booting = false;
        webviewBootStatus.value = "ready";
      })
      .catch((error) => {
        const message =
          error instanceof Error ? error.message : String(error ?? "unknown error");
        booting = false;
        webviewBootStatus.value = "failed";
        webviewBootMessage.value = message;
        console.error("webviewInitHost failed", error);
        // Do not leave a half-created WebView2 controller behind.
        void import("./webview-setup-host")
          .then(({ disposeWebviewHost }) => disposeWebviewHost())
          .catch(() => {});
      });
  }, 300);
};

const shutdownHostBridge = () => {
  // Best-effort: if the panel/webview is already gone, still ask the local
  // Bridge process to exit so it does not outlive the plugin.
  void import("./api/host-bridge")
    .then(({ shutdownBridge }) => shutdownBridge())
    .catch(() => {});
};

const onUxpCommand = (event: any) => {
  const commandId = String(event?.commandId || "");
  if (commandId !== "uxpshowpanel" && commandId !== "uxphidepanel") return;
  const visible = commandId === "uxpshowpanel";
  console.log("[host] panel visibility command:", commandId);
  import("./webview-setup-host")
    .then(({ notifyPanelVisibility }) => notifyPanelVisibility(visible))
    .catch(() => {});
};

onMounted(() => {
  if (webviewUI) window.addEventListener("beforeunload", shutdownHostBridge);
  // Photoshop 不保证 entrypoints 的 panel hide/show 生效；社区验证可用的信号是
  // 文档级的 uxpcommand（uxphidepanel / uxpshowpanel）。收到后转给 webview。
  document.addEventListener("uxpcommand", onUxpCommand as EventListener);
});

onBeforeUnmount(() => {
  document.removeEventListener("uxpcommand", onUxpCommand as EventListener);
  if (!webviewUI) return;
  window.removeEventListener("beforeunload", shutdownHostBridge);
  shutdownHostBridge();
  if (!booted) return;
  // Dispose the WebView2 after the shutdown request.
  import("./webview-setup-host")
    .then(({ disposeWebviewHost }) => disposeWebviewHost())
    .catch((error) => {
      console.warn("disposeWebviewHost failed", error);
    });
});
</script>

<template>
  <main
    v-if="webviewUI && webviewBootStatus !== 'ready'"
    class="webview-host-shell"
  >
    <div class="webview-host-placeholder">
      <p v-if="webviewBootStatus === 'failed'">{{ webviewPlaceholderText }}</p>
      <!-- UXP host 的原生 button 字体大小不可改；用 role=button 的 div 承载 -->
      <div
        v-if="webviewBootStatus === 'idle' || webviewBootStatus === 'loading' || webviewBootStatus === 'failed'"
        class="load-panel-button startup-host-button"
        role="button"
        :tabindex="webviewBootStatus === 'loading' ? -1 : 0"
        :aria-disabled="webviewBootStatus === 'loading'"
        :class="{ 'is-disabled': webviewBootStatus === 'loading' }"
        @click="bootWebview()"
        @keydown.enter="bootWebview()"
        @keydown.space.prevent="bootWebview()"
      >
        {{ webviewBootStatus === "loading" ? "服务启动中…" : webviewBootStatus === "failed" ? "重试加载" : "启动服务" }}
      </div>
      <p v-if="webviewBootStatus === 'idle'" class="host-start-hint">请点击按钮。</p>
    </div>
  </main>
  <main v-else-if="!webviewUI" class="fallback-shell">
    <p>当前构建未启用 Webview UI。</p>
  </main>
</template>

<style scoped>
.webview-host-shell,
.fallback-shell {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
}

.webview-host-shell {
  display: flex;
  align-items: stretch;
  justify-content: stretch;
  background: #171a1f;
  z-index: 1;
}

.webview-host-placeholder,
.fallback-shell {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 100%;
  padding: 16px;
  box-sizing: border-box;
  color: #c8d1dc;
  font-size: 13px;
  text-align: center;
}

.webview-host-placeholder {
  flex-direction: column;
  gap: 12px;
}

.load-panel-button {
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
  user-select: none;
  outline: none;
}

.load-panel-button:hover {
  background: #1f6a9a;
  border-color: #2a7aba;
}

.load-panel-button.is-disabled,
.load-panel-button[aria-disabled="true"] {
  background: #3a424d;
  border-color: #4a5563;
  color: #9aa7b3;
  cursor: default;
}

.load-panel-button:focus-visible {
  box-shadow: 0 0 0 2px rgba(108, 182, 255, 0.55);
}

.webview-host-placeholder p,
.fallback-shell p {
  margin: 0;
}

.host-start-hint {
  color: #f0c36d;
  font-size: 14px;
  line-height: 1.6;
}
</style>
