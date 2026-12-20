import { UXP_Manifest, UXP_Config } from "vite-uxp-plugin";

const extraPrefs = {
  hotReloadPort: 8080,
  webviewUi: true,
  webviewReloadPort: 8082,
  copyZipAssets: [],
  uniqueIds: true,
};

export const id = "com.pstransporter.plugin";
const name = "PS-to-Web";

const manifest: UXP_Manifest = {
  id,
  name,
  version: "1.15.79",
  main: "index.html",
  manifestVersion: 5,
  host: {
    app: "PS",
    minVersion: "24.2.0",
  },
  entrypoints: [
    {
      type: "panel",
      id: `${id}.main`,
      label: {
        default: name,
      },
      minimumSize: { width: 280, height: 200 },
      maximumSize: { width: 2000, height: 2000 },
      preferredDockedSize: { width: 280, height: 400 },
      preferredFloatingSize: { width: 450, height: 500 },
      icons: [
        {
          width: 23,
          height: 23,
          path: "icons/dark.png",
          scale: [1, 2],
          theme: ["darkest", "dark", "medium"],
          species: ["chrome"],
        },
        {
          width: 23,
          height: 23,
          path: "icons/light.png",
          scale: [1, 2],
          theme: ["lightest", "light"],
          species: ["chrome"],
        },
      ],
    },
  ],
  featureFlags: {
    enableAlerts: true,
  },
  requiredPermissions: {
    localFileSystem: "fullAccess",
    launchProcess: {
      schemes: ["https", "http", "file", "ws"],
      extensions: [".bat", ".cmd", ".exe", ".vbs", ""],
    },
    network: {
      domains: [
        "http://127.0.0.1",
        "http://127.0.0.1:19001",
        "http://127.0.0.1:19001/api/health",
        "http://127.0.0.1:19001/api/tasks",
        "http://127.0.0.1:19001/api/latest-task",
        "http://127.0.0.1:19001/api/latest-result",
        "http://127.0.0.1:19001/api/shutdown",
        "http://127.0.0.1:19002",
        "http://127.0.0.1:19003",
        "http://127.0.0.1:19004",
        "http://127.0.0.1:19005",
        "http://localhost",
        "http://localhost:19001",
        "http://localhost:19001/api/health",
        "http://localhost:19001/api/tasks",
        "http://localhost:19001/api/latest-task",
        "http://localhost:19001/api/latest-result",
        "http://localhost:19001/api/shutdown",
        "http://localhost:19002",
        "http://localhost:19003",
        "http://localhost:19004",
        "http://localhost:19005",
        "ws://127.0.0.1:19001",
        "ws://127.0.0.1:19002",
        "ws://127.0.0.1:19003",
        "ws://127.0.0.1:19004",
        "ws://127.0.0.1:19005",
        "ws://localhost:19001",
        "ws://localhost:19002",
        "ws://localhost:19003",
        "ws://localhost:19004",
        "ws://localhost:19005",
        `ws://localhost:${extraPrefs.hotReloadPort}`,
      ],
    },
    clipboard: "readAndWrite",
    webview: {
      allow: "yes",
      allowLocalRendering: "yes",
      domains: "all",
      enableMessageBridge: "localAndRemote",
    },
    ipc: {
      enablePluginCommunication: true,
    },
    allowCodeGenerationFromStrings: true,
  },
  icons: [
    {
      width: 24,
      height: 24,
      path: "icons/plugin-icon.png",
      scale: [1],
      theme: ["darkest", "dark", "medium", "lightest", "light", "all"],
      species: ["pluginList"],
    },
    {
      width: 24,
      height: 24,
      path: "icons/plugin-icon@2x.png",
      scale: [2],
      theme: ["darkest", "dark", "medium", "lightest", "light", "all"],
      species: ["pluginList"],
    },
  ],
};

export const config: UXP_Config = {
  manifest,
  ...extraPrefs,
};
