#!/usr/bin/env node
// Browser smoke test for the app bundle: serves www/ and runs it under a fake
// Capacitor runtime (in-memory Filesystem / Share / PilogSecure) to check the
// .md mirror, rename/delete, Keystore token routing, vault encryption + lock,
// move-into-vault and native export. Needs `npm run web` first and Playwright
// (`npm i -D playwright && npx playwright install chromium`).
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

let chromium;
try { ({ chromium } = await import("playwright")); } catch {
  console.error("playwright is not installed: npm i -D playwright && npx playwright install chromium");
  process.exit(2);
}

const www = join(dirname(fileURLToPath(import.meta.url)), "..", "www");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
const server = createServer((req, res) => {
  const p = join(www, decodeURIComponent(req.url.split("?")[0]).replace(/\/$/, "/index.html"));
  if (!p.startsWith(www) || !existsSync(p)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "Content-Type": types[extname(p)] || "application/octet-stream" });
  res.end(readFileSync(p));
}).listen(0);
const url = `http://127.0.0.1:${server.address().port}/`;

const fakeCapacitor = () => {
  const K = "__mock.";
  const load = (n) => JSON.parse(Storage.prototype.getItem.call(localStorage, K + n) || "{}");
  const save = (n, v) => Storage.prototype.setItem.call(localStorage, K + n, JSON.stringify(v));
  const key = (o) => (o.directory || "") + ":" + o.path;
  const fs = {
    readdir: async o => {
      const prefix = key(o) + "/";
      const entries = new Map();
      for (const path of Object.keys(load("fs"))) {
        if (!path.startsWith(prefix)) continue;
        const [name, sub] = path.slice(prefix.length).split("/");
        entries.set(name, { name, type: sub ? "directory" : "file" });
      }
      return { files: Array.from(entries.values()) };
    },
    writeFile: async (o) => { const f = load("fs"); f[key(o)] = o.data; save("fs", f); return { uri: "file://" + key(o) }; },
    readFile: async (o) => { const f = load("fs"); if (!(key(o) in f)) throw new Error("File does not exist"); return { data: f[key(o)] }; },
    deleteFile: async (o) => { const f = load("fs"); if (!(key(o) in f)) throw new Error("File does not exist"); delete f[key(o)]; save("fs", f); },
    rename: async (o) => {
      const f = load("fs"), a = o.directory + ":" + o.from, b = (o.toDirectory || o.directory) + ":" + o.to;
      f[b] = f[a]; delete f[a]; save("fs", f);
    },
    getUri: async (o) => ({ uri: "file://" + key(o) })
  };
  const sec = {
    get: async (o) => ({ value: load("sec")[o.key] || "" }),
    set: async (o) => { const s = load("sec"); s[o.key] = o.value; save("sec", s); },
    remove: async (o) => { const s = load("sec"); delete s[o.key]; save("sec", s); },
    bioStatus: async () => ({ available: false, enrolled: false }),
    setSecure: async () => {},
    setTheme: async (o) => { window.__nativeTheme = o.dark ? "dark" : "light"; },
    ready: async () => { window.__nativeReady = (window.__nativeReady || 0) + 1; }
  };
  window.__shared = [];
  window.__voiceCalls = [];
  let voiceConfig = { configured: false, region: "cn" };
  const input = { recognize: async (o) => {
    window.__voiceCalls.push({ method: "recognize", ...o });
    return window.__voiceCancel ? { cancelled: true } : { text: "听写文字" };
  } };
  const speech = {
    status: async () => voiceConfig,
    configure: async ({ region }) => (voiceConfig = { configured: true, region }),
    clear: async () => (voiceConfig = { configured: false, region: "cn" }),
    speak: (o) => {
      window.__voiceCalls.push({ method: "speak", ...o });
      if (window.__voiceHold) return new Promise((r) => { window.__voiceFinish = r; });
      return Promise.resolve({ stopped: false });
    },
    stop: async () => {
      window.__voiceCalls.push({ method: "stop" });
      if (window.__voiceFinish) window.__voiceFinish({ stopped: true });
    }
  };
  window.Capacitor = {
    isNativePlatform: () => true,
    Plugins: { VoiceInput: input, PilogSpeech: speech, Filesystem: fs, PilogSecure: sec, Share: { share: async (o) => { window.__shared.push(o); } } }
  };
};

let ok = true;
const check = (name, cond, detail = "") => {
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}${cond ? "" : " — " + detail}`);
  ok = ok && !!cond;
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
const gh = { online: false, calls: [] };
await ctx.route(/api\.github\.com/, (r) => {
  const q = r.request(), u = new URL(q.url()), m = q.method(), p = u.pathname.replace("/repos/Meredith2328/pilog", "");
  if (!gh.online) return r.abort();
  gh.calls.push({ m, p, auth: q.headers().authorization, body: q.postDataJSON && q.method() !== "GET" ? q.postDataJSON() : null });
  const json = (status, body) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  if (m === "GET" && p === "") return json(200, { permissions: { push: true } });
  if (m === "GET" && p === "/git/ref/heads/pilog") return json(200, { object: { sha: "base123" } });
  if (m === "GET" && (p.startsWith("/contents/") || p.startsWith("/git/ref/"))) return json(404, { message: "Not Found" });
  if (m === "POST" && p === "/git/refs") return json(201, {});
  if (m === "PUT" && p.startsWith("/contents/")) return json(201, {});
  if (m === "GET" && p === "/pulls") return json(200, []);
  if (m === "POST" && p === "/pulls") return json(201, { html_url: "https://github.com/Meredith2328/pilog/pull/99", number: 99 });
  return json(500, { message: "unexpected " + m + " " + p });
});
await ctx.addInitScript(fakeCapacitor);
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

const fsState = () => page.evaluate(() => JSON.parse(Storage.prototype.getItem.call(localStorage, "__mock.fs") || "{}"));
const settle = () => page.waitForTimeout(900);
const shot = (name) => process.env.SHOTS ? page.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null;
const openDrafts = async () => { await page.click("#btn-drafts"); await page.waitForTimeout(250); };
const openMore = async () => {
  await page.click("#d-menu");
  await page.waitForTimeout(100);
  await page.click('#d-menu-pop [data-open="more"]');
  await page.waitForTimeout(250);
};

console.log("notes space");
await page.goto(url);
await page.waitForSelector("#f-body");
console.log("voice controls");
await page.fill("#f-body", "前缀后缀");
await page.$eval("#f-body", (e) => e.setSelectionRange(2, 2));
await page.click("#voice-input");
await page.waitForFunction(() => document.querySelector("#f-body").value === "前缀听写文字后缀");
await page.evaluate(() => { window.__voiceCancel = true; });
await page.click("#voice-input");
check("cancelled dictation keeps draft unchanged", await page.inputValue("#f-body") === "前缀听写文字后缀");
await page.fill("#f-body", "## 系统朗读");
await page.$eval("#f-body", (e) => e.setSelectionRange(0, 0));
await page.evaluate(() => { window.__voiceHold = true; });
await page.click("#voice-read");
await page.waitForFunction(() => document.querySelector("#voice-read").textContent === "停止");
await page.click("#voice-read");
await page.waitForFunction(() => document.querySelector("#voice-read").textContent === "朗读");
let voiceCalls = await page.evaluate(() => window.__voiceCalls);
check("system TTS reads plain text and supports stop",
  voiceCalls.some((x) => x.method === "speak" && x.provider === "system" && x.text === "系统朗读") &&
  voiceCalls.some((x) => x.method === "stop"));
await page.evaluate(() => { window.__voiceHold = false; });
await openDrafts();
await openMore();
await page.click("#voice-settings");
await page.selectOption("#voice-provider", "minimax");
await page.selectOption("#voice-region", "global");
await page.fill("#voice-key", "fake-test-key-not-a-real-secret");
await page.click("#voice-save");
await page.waitForFunction(() => document.querySelector("#voice-msg").textContent === "已保存");
check("MiniMax credentials not kept in the DOM or browser storage",
  (await page.inputValue("#voice-key")) === "" &&
  await page.evaluate(() => !JSON.stringify(localStorage).includes("fake-test-key")));
await page.click("#sheet-voice [data-close]");
await page.waitForSelector("#sheet-voice.is-open", { state: "detached" });
await page.evaluate(() => { window.confirm = () => false; });
await page.click("#voice-read");
check("declining consent sends no MiniMax request",
  !(await page.evaluate(() => window.__voiceCalls.some((x) => x.provider === "minimax"))));
await page.evaluate(() => { window.confirm = () => true; });
await page.click("#voice-read");
await page.waitForFunction(() => window.__voiceCalls.some((x) => x.provider === "minimax" && x.cloudConsent));
await page.fill("#f-body", "勿发送   正文");
await page.$eval("#f-body", (e) => e.setSelectionRange(3, 6));
await page.click("#voice-read");
check("selecting only whitespace does not send the whole draft",
  (await page.evaluate(() => window.__voiceCalls.filter((x) => x.provider === "minimax").length)) === 1);
await page.fill("#f-body", "长".repeat(501));
await page.$eval("#f-body", (e) => e.setSelectionRange(0, 0));
await page.click("#voice-read");
check("over-limit MiniMax text is not sent",
  (await page.evaluate(() => window.__voiceCalls.filter((x) => x.provider === "minimax").length)) === 1);
await page.fill("#f-body", "");
await page.fill("#f-title", "Hello Pilog App");
await page.fill("#f-body", "## 小标题\n\n正文 **加粗**。");
await settle();
await shot("1-notes-editor");
check("splash released after first paint", await page.evaluate(() => window.__nativeReady >= 1));
let files = await fsState();
/* new drafts get a date+number filename until 文件名 is edited, so take the
   mirrored path from the fake filesystem instead of assuming one */
const mirroredNotes = (f) => Object.keys(f).filter((k) => /^DOCUMENTS:pilog\/posts\/toy\/[^/]+\.md$/.test(k));
const firstKey = mirroredNotes(files)[0];
check("draft mirrored to Documents/pilog/posts/<cat>/<slug>.md", mirroredNotes(files).length === 1 && !!firstKey, Object.keys(files).join(", "));
check("mirrored file has pilog front matter",
  /^---\ntitle: Hello Pilog App\ndate: \d{4}-\d\d-\d\d/.test((firstKey && files[firstKey]) || ""), (firstKey && files[firstKey]) || "");

await page.click('.tab[data-view="meta"]');
await page.fill("#f-slug", "renamed-note");
await settle();
files = await fsState();
check("rename moves the .md file", "DOCUMENTS:pilog/posts/toy/renamed-note.md" in files && !(firstKey in files), Object.keys(files).join(", "));

await page.click('.tab[data-view="write"]');
await page.click(".cta");
await page.waitForTimeout(250);
await shot("2-export-sheet");
await page.click("#btn-download");
await page.waitForTimeout(400);
const shared = await page.evaluate(() => window.__shared);
check("export goes through the native share sheet", shared.length === 1 && /export\/renamed-note\.md$/.test(shared[0].files[0]), JSON.stringify(shared));
await page.click("#sheet-export [data-close]");

await openDrafts();
await page.click("#btn-new");
await page.fill("#f-title", "Second note");
await page.fill("#f-body", "to be moved into the vault");
await settle();
files = await fsState();
const secondKey = mirroredNotes(files).find((k) => k !== "DOCUMENTS:pilog/posts/toy/renamed-note.md");
check("second draft mirrored", !!secondKey, Object.keys(files).join(", "));

await openDrafts();
check("wipe-all button is gone", (await page.$("#btn-wipe")) === null);
await openMore();
const vaultEntry = await page.$("#sheet-more #app-vault");
check("vault entry is injected into the 更多 sheet",
  !!vaultEntry && (await vaultEntry.textContent()).includes("私密库") && (await vaultEntry.isVisible()));
await page.click('#sheet-more [data-open="connectors"]');
await page.waitForSelector("#sheet-connectors.is-open");
await page.fill("#tok-in", "github_pat_" + "x".repeat(40));
await page.check("#tok-remember");
await page.click("#btn-tok-save");
await page.waitForTimeout(400);
const sec = await page.evaluate(() => JSON.parse(Storage.prototype.getItem.call(localStorage, "__mock.sec") || "{}"));
check("token stored via PilogSecure, not in WebView localStorage",
  /^github_pat_/.test(sec["pilog.write.ghToken"] || "") && !(await page.evaluate(() => Object.keys(localStorage).includes("pilog.write.ghToken"))),
  JSON.stringify({ sec, session: await page.evaluate(() => sessionStorage.getItem("pilog.write.ghToken")), msg: await page.textContent("#tok-msg") }));
await page.click("#sheet-connectors [data-close]");

gh.online = true;
await openDrafts();
await page.click('#draft-list .drow:has-text("Hello Pilog App") [data-act="open"]');
check("loaded draft defaults to blogPublish=false", await page.evaluate(() => window.__pilogWrite.current().blogPublish === false));
await page.click(".cta");
await page.waitForTimeout(200);
await page.check("#deliver-cur-stage", { force: true });
await page.click("#btn-open-publish");
await page.waitForSelector("#sheet-publish.is-open");
await page.waitForSelector("#pub-diff-list .diff-card");
await page.waitForFunction(() => !document.querySelector("#btn-publish").disabled);
await page.click("#btn-publish");
await page.waitForSelector("#pub-out .pub-box.is-ok", { timeout: 5000 }).catch(() => {});
const put = gh.calls.find((c) => c.m === "PUT");
const pr = gh.calls.find((c) => c.m === "POST" && c.p === "/pulls");
check("publish sends the Keystore token to api.github.com", gh.calls.length > 0 && gh.calls.every((c) => /^Bearer github_pat_x+$/.test(c.auth || "")));
check("publish writes blogs/posts/<cat>/<slug>.md on a write/ branch",
  put && put.p === "/contents/blogs/posts/toy/renamed-note.md" && /^write\//.test(put.body.branch), JSON.stringify(put));
check("publish opens a PR into pilog", pr && pr.body.base === "pilog" && (await page.textContent("#pub-out")).includes("#99"), JSON.stringify(pr));
gh.online = false;
await page.click("#sheet-publish [data-close]");

console.log("image library");
await openDrafts();
await page.click("#d-menu");
await page.waitForTimeout(100);
await page.click("#d-images");
await page.waitForTimeout(300);
check("image bridge hooks are exposed",
  await page.evaluate(() => ["__pilogMirrorAsset", "__pilogDeleteAsset", "__pilogRenameAsset", "__pilogShareAsset"]
    .every((n) => typeof window[n] === "function")));
/* 8x8 red PNG, small enough to keep the smoke fast but real enough to decode */
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGO8o6HBgA0wYRUdtBIA78QBPFxuqR4AAAAASUVORK5CYII=", "base64");
await page.setInputFiles("#img-file", { name: "tiny.png", mimeType: "image/png", buffer: TINY_PNG });
await page.waitForSelector("#img-editor:not([hidden])", { timeout: 5000 }).catch(() => {});
await page.waitForFunction(
  () => Object.keys(JSON.parse(Storage.prototype.getItem.call(localStorage, "__mock.fs") || "{}")).some((k) => k.startsWith("DOCUMENTS:pilog/assets/")),
  undefined, { timeout: 5000 }).catch(() => {});
await shot("7-image-editor");
files = await fsState();
const assetKeys = Object.keys(files).filter((k) => k.startsWith("DOCUMENTS:pilog/assets/"));
check("imported image is mirrored to Documents/pilog/assets/", assetKeys.length === 1, Object.keys(files).join(", "));
const assetName = assetKeys.length ? assetKeys[0].slice("DOCUMENTS:pilog/assets/".length) : "";
const sharesBefore = (await page.evaluate(() => window.__shared || [])).length;
await page.click("#img-share");
await page.waitForFunction((n) => (window.__shared || []).length > n, sharesBefore, { timeout: 5000 }).catch(() => {});
await page.waitForTimeout(300);
files = await fsState();
const sharedNow = await page.evaluate(() => window.__shared || []);
const sharedImg = sharedNow[sharedNow.length - 1] || {};
check("image share writes CACHE export and calls Share.share",
  !!assetName && !!files["CACHE:export/" + assetName] &&
  sharedNow.length === sharesBefore + 1 &&
  sharedImg.dialogTitle === "分享图片" && sharedImg.title === assetName &&
  /export\/img-.+\.png$/.test((sharedImg.files || [])[0] || ""),
  JSON.stringify({ assetKeys, cache: Object.keys(files).filter((k) => k.startsWith("CACHE:")), shared: sharedImg }));
await page.click("#sheet-images [data-close]");
await page.waitForTimeout(250);

console.log("vault space");
await openDrafts();
await shot("3-drafts-sheet");
await openMore();
await page.click("#app-vault");
await page.waitForSelector(".vgate");
check("editor stays hidden behind the vault gate", await page.$eval("#app", (a) => getComputedStyle(a).visibility === "hidden"));
await shot("4-vault-create");
await page.fill("#vg-pw", "correct horse");
await page.fill("#vg-pw2", "correct horse");
await page.click("#vg-go");
await page.waitForSelector(".vgate", { state: "detached" });
check("vault opens with its own empty draft list", (await page.inputValue("#f-body")) === "");
check("vault never exposes voice controls", (await page.locator("#voice-input, #voice-read, #voice-settings").count()) === 0);
await page.fill("#f-title", "Secret diary");
await page.fill("#f-body", "SECRET-PLAINTEXT-42");
await settle();
await shot("5-vault-editor");
files = await fsState();
const blob = files["DATA:vault/vault.json"] || "";
check("vault persisted as an encrypted blob", blob.length > 0 && !blob.includes("SECRET-PLAINTEXT-42") && !blob.includes("Secret diary"));
check("vault note never reaches WebView storage or Documents",
  !(await page.evaluate(() => Object.keys(localStorage).some((k) => (localStorage[k] || "").includes("SECRET-PLAINTEXT-42")))) &&
  !Object.keys(files).some((k) => k.startsWith("DOCUMENTS:") && files[k].includes("SECRET")));
check("no password material stored", !blob.includes("correct horse"));

await openDrafts();
await openMore();
await page.click("#app-move");
await page.click('#app-move-list [data-move]:has-text("Second note")');
await settle();
files = await fsState();
check("move into vault deletes the plain .md", !(secondKey in files), Object.keys(files).join(", "));
check("moved note is open in the vault", (await page.inputValue("#f-body")) === "to be moved into the vault");

await page.click("#app-lock");
await page.waitForSelector(".vgate");
await page.fill("#vg-pw", "wrong password");
await page.click("#vg-go");
await page.waitForTimeout(1500);
check("wrong password is rejected", (await page.textContent("#vg-msg")).includes("不对"));
await page.fill("#vg-pw", "correct horse");
await page.click("#vg-go");
await page.waitForSelector(".vgate", { state: "detached" });
await openDrafts();
const titles = await page.$$eval("#draft-list .drow-t", (n) => n.map((x) => x.textContent));
check("unlock restores both vault notes", titles.includes("Secret diary") && titles.includes("Second note"), titles.join(" | "));

await openMore();
await page.click("#app-leave");
await page.waitForSelector("#f-body");
await settle();
await openDrafts();
const plain = await page.$$eval("#draft-list .drow-t", (n) => n.map((x) => x.textContent));
check("notes space shows only the non-vault note", plain.length === 1 && plain[0] === "Hello Pilog App", plain.join(" | "));
await page.click('#draft-list .drow:has-text("Hello Pilog App") [data-act="archive"]');
await page.waitForTimeout(250);
check("archiving removes the draft from the normal list", (await page.$$eval("#draft-list .drow", (n) => n.length)) === 0);
await page.click("#d-menu");
await page.waitForTimeout(100);
await page.click("#d-archived");
await page.waitForTimeout(250);
const archivedRow = await page.$('#draft-list .drow [data-act="del"]');
check("归档 view lists the archived draft", !!archivedRow);
check("归档 view swaps ⋯ for a ← back button",
  (await page.$eval("#d-back", (b) => !b.hidden)) && (await page.$eval("#d-menu", (b) => b.hidden)));
const del = page.locator('#draft-list .drow [data-act="del"]');
await del.click(); await del.click();
await settle();
check("deleting a draft deletes its .md", !("DOCUMENTS:pilog/posts/toy/renamed-note.md" in (await fsState())));
await page.click("#d-back");
await page.waitForTimeout(250);
await openMore();
await page.click("#btn-theme");
await page.waitForTimeout(200);
check("system bars follow the in-app theme toggle", (await page.evaluate(() => window.__nativeTheme)) === "dark");
await page.click("#sheet-more [data-close]");
await page.waitForTimeout(300);
await shot("6-dark-editor");
check("legacy #app-piwiki is removed in unified connectors UI", (await page.$("#app-piwiki")) === null);
await page.click("#status-pill");
await page.waitForSelector("#sheet-connectors.is-open", { timeout: 3000 }).catch(() => {});
await page.waitForTimeout(300);
check("clicking #status-pill opens #sheet-connectors", await page.evaluate(() => document.querySelector("#sheet-connectors").classList.contains("is-open")));
await page.locator("#card-conn-hub > summary").scrollIntoViewIfNeeded();
await page.click("#card-conn-hub > summary");
await page.locator("#conn-hub-on").scrollIntoViewIfNeeded();
await page.check("#conn-hub-on");
await page.fill("#sync-cloud-url", "/notes");
await page.fill("#sync-cloud-tok", "pinotes_test_token_123456");
await page.locator("#sync-remember").scrollIntoViewIfNeeded();
await page.check("#sync-remember");
await page.locator("#btn-sync-save").scrollIntoViewIfNeeded();
await page.click("#btn-sync-save");
await page.waitForTimeout(250);
const sec2 = await page.evaluate(() => JSON.parse(Storage.prototype.getItem.call(localStorage, "__mock.sec") || "{}"));
check("cloudToken stored via PilogSecure, not in WebView localStorage",
  sec2["pilog.write.cloudToken"] === "pinotes_test_token_123456" &&
  !(await page.evaluate(() => Object.keys(localStorage).includes("pilog.write.cloudToken"))),
  JSON.stringify(sec2));
await page.click("#sheet-connectors [data-close]");
await page.waitForTimeout(150);
check("no page errors", errors.length === 0, errors.join("\n"));

// Simulate two writers editing one mirrored file between launches.
const mp = await browser.newPage();
await mp.addInitScript(fakeCapacitor);
mp.on("pageerror", e => errors.push(String(e)));
await mp.goto(url);
await mp.fill("#f-body", "base");
await mp.waitForFunction(() => localStorage.getItem("__mock.fs")?.includes("base"));
await mp.evaluate(() => {
  const draft = __pilogWrite.current();
  localStorage["pilog.write.d." + draft.id] = JSON.stringify({ ...draft, body: "local edit" });
  const files = JSON.parse(localStorage["__mock.fs"]);
  const path = Object.keys(files)[0];
  files[path] = files[path].replace("base", "external edit");
  localStorage["__mock.fs"] = JSON.stringify(files);
});
for (let pass = 0; pass < 2; pass++) {
  await mp.reload();
  await mp.waitForFunction(() => window.__pilogWrite && JSON.parse(localStorage["pilog.write.index"]).ids.length >= 2);
  await mp.waitForTimeout(500);
}
check("two-way mirror keeps concurrent local and external edits once across restarts",
  await mp.evaluate(() => {
    const ds = JSON.parse(localStorage["pilog.write.index"]).ids.map(id => JSON.parse(localStorage["pilog.write.d." + id]));
    return ds.length === 2 && __pilogWrite.current().body === "local edit" &&
      ds.some(d => d.backupOf && d.archived && d.body.includes("external edit"));
  }) && !errors.length, errors.join("\n"));
await mp.close();

await browser.close();
server.close();
console.log(ok ? "ALL PASS" : "FAILURES");
process.exit(ok ? 0 : 1);
