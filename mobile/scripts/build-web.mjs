#!/usr/bin/env node
// Builds mobile/www cleanly from apps/write/ plus deduplicated site fonts and
// mobile/web/platform-android.js (via window.PilogPlatform, zero JS patching).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mobile = join(here, "..");
const repo = join(mobile, "..");
const out = join(mobile, "www");
const srcDir = join(repo, "apps", "write");
const srcHtml = join(srcDir, "index.html");

if (!existsSync(srcHtml)) {
  console.error("apps/write/index.html not found — build from a branch with modular writer.");
  process.exit(1);
}

let html = readFileSync(srcHtml, "utf8").replace(/\r\n?/g, "\n");
const fontLink = '<link rel="stylesheet" href="/css/fonts.css">';
if (!html.includes(fontLink)) {
  throw new Error('apps/write/index.html missing expected <link rel="stylesheet" href="/css/fonts.css">');
}
html = html.replace(
  fontLink,
  '<link rel="stylesheet" href="css/fonts.css">\n<link rel="stylesheet" href="native.css">\n<script src="platform-android.js"></script>\n<script src="voice-android.js"></script>'
);

rmSync(out, { recursive: true, force: true });
cpSync(srcDir, out, { recursive: true });
writeFileSync(join(out, "index.html"), html);

// The site ships each variable font once per weight; the app points every
// weight at the first identical file so the APK (and WebView) load it once.
const fontDir = join(repo, "generator", "static", "fonts");
const seen = new Map();
mkdirSync(join(out, "fonts"), { recursive: true });
const css = readFileSync(join(repo, "generator", "static", "css", "fonts.css"), "utf8")
  .replace(/url\('\.\.\/fonts\/([^']+)'\)/g, (m, name) => {
    const hash = createHash("sha256").update(readFileSync(join(fontDir, name))).digest("hex");
    if (!seen.has(hash)) { seen.set(hash, name); cpSync(join(fontDir, name), join(out, "fonts", name)); }
    return `url('../fonts/${seen.get(hash)}')`;
  });
writeFileSync(join(out, "css", "fonts.css"), css);
cpSync(join(mobile, "web"), out, { recursive: true });
console.log(`www/ built cleanly from apps/write/ (${html.length} chars)`);
