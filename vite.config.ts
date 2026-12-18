import { defineConfig } from "vite";
import { runAction, uxp } from "vite-uxp-plugin";
import vue from "@vitejs/plugin-vue";

import { config } from "./uxp.config";

const action = process.env.BOLT_ACTION;
const mode = process.env.MODE;
process.env.VITE_BOLT_MODE = mode;
process.env.VITE_BOLT_WEBVIEW_UI = (config.webviewUi === true).toString();
process.env.VITE_BOLT_WEBVIEW_PORT = config.webviewReloadPort.toString();

if (action) runAction(config, action);

const shouldNotEmptyDir =
  mode === "dev" ||
  process.env.BOLT_NO_EMPTY_OUT_DIR === "true";

export default defineConfig({
  // UXP loads index.html from the plugin folder; relative asset paths are safer
  // for manual ZIP installs than absolute /assets/...
  base: "./",
  plugins: [
    uxp(config, mode),
    vue(),
  ],
  build: {
    outDir: process.env.BOLT_OUT_DIR || "dist",
    sourcemap: mode === "dev",
    minify: false,
    emptyOutDir: !shouldNotEmptyDir,
    rollupOptions: {
      external: [
        "photoshop",
        "uxp",
        "fs",
        "os",
        "path",
        "process",
        "shell",
      ],
      output: {
        format: "iife",
      },
    },
  },
  publicDir: "public",
});
