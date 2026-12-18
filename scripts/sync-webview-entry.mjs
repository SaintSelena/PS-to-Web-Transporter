import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const source = resolve(root, "public", "webview-ui", "index.html");

if (!existsSync(source)) {
  console.error("[sync-webview-entry] webview not built: " + source);
  process.exit(1);
}

const content = readFileSync(source);

// Ensure target directories exist
mkdirSync(resolve(root, "dist", "webview-ui"), { recursive: true });

// Copy to public/webview-ui/main.html (same dir, different name)
writeFileSync(resolve(root, "public", "webview-ui", "main.html"), content);

// Copy to dist/webview-ui/ (main.html is the only entry consumed by the host)
writeFileSync(resolve(root, "dist", "webview-ui", "main.html"), content);
try { unlinkSync(resolve(root, "dist", "webview-ui", "index.html")); } catch {}

console.log("[sync-webview-entry] synced webview entries");
