import { store } from "../store.js";
import { esc } from "../utils.js";
import { computeUnifiedDiff } from "../diff.js";

const MAX_HISTORY = 80;
const MAX_DEBUG = 200;
const MAX_DIFF_LINES = 60;
const MAX_DIFF_BYTES = 4096;
const DEBUG_SESSION_KEY = "pilog.write.syncDebugLines";

const _listeners = [];
let _debugLines = [];
let _historyCache = null;

// Clear pre-upgrade logs. New diagnostics live in memory only.
try { sessionStorage.removeItem(DEBUG_SESSION_KEY); } catch (e) { /* unavailable */ }

function notify() {
  for (let i = 0; i < _listeners.length; i++) {
    try { _listeners[i](); } catch (e) { /* ignore */ }
  }
}

export function subscribeSyncLog(fn) {
  if (typeof fn === "function" && _listeners.indexOf(fn) < 0) _listeners.push(fn);
}

export function isDebugEnabled() {
  return !!store.get("syncDebug");
}

export function setDebugEnabled(on) {
  store.set("syncDebug", !!on);
  if (on) debugLog("DEBUG", "已开启 DEBUG 同步日志");
  else clearDebugLines();
}

function redactSecrets(s) {
  return String(s == null ? "" : s)
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer ***")
    .replace(/(github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, "$1***")
    .replace(/\b[0-9a-f]{48,64}\b/gi, function (m) { return m.slice(0, 6) + "…" + m.slice(-4); });
}

export function debugLog(tag, msg, meta) {
  if (!isDebugEnabled() || document.documentElement.classList.contains("is-vault")) return;
  const entry = {
    ts: Date.now(),
    tag: String(tag || "SYNC").toUpperCase(),
    msg: redactSecrets(msg),
    meta: meta ? redactSecrets(typeof meta === "string" ? meta : JSON.stringify(meta)) : "",
  };
  _debugLines.push(entry);
  if (_debugLines.length > MAX_DEBUG) _debugLines = _debugLines.slice(-MAX_DEBUG);
  notify();
  return entry;
}

export function getDebugLines() {
  return _debugLines.slice();
}

export function clearDebugLines() {
  _debugLines = [];
  try { sessionStorage.removeItem(DEBUG_SESSION_KEY); } catch (e) { /* ignore */ }
  notify();
}

export function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

export function formatTimeShort(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  if (isNaN(d.getTime())) return "—";
  return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " +
    pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
}

function formatTimeMs(ts) {
  const d = new Date(ts || Date.now());
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds()) + "." + ms;
}

export function formatDebugText() {
  if (!_debugLines.length) return "(暂无日志)";
  return _debugLines.map(function (ln) {
    return "[" + formatTimeMs(ln.ts) + "] [" + ln.tag + "] " + ln.msg + (ln.meta ? " " + ln.meta : "");
  }).join("\n");
}

export function shortSha(sha) {
  return String(sha || "").trim().slice(0, 7);
}

export function formatDiffText(oldText, newText) {
  const diff = computeUnifiedDiff(oldText || "", newText || "", 2);
  if (!diff || diff.status === "unchanged" || !diff.hunks || !diff.hunks.length) {
    return { status: "unchanged", added: 0, removed: 0, diffText: "" };
  }
  const lines = [];
  let bytes = 0;
  let emitted = 0;
  let truncated = false;
  for (let i = 0; i < diff.hunks.length && !truncated; i++) {
    const hk = diff.hunks[i];
    const hdr = "@@ -" + hk.oldStart + "," + hk.oldCount + " +" + hk.newStart + "," + hk.newCount + " @@";
    if (bytes + hdr.length + 1 > MAX_DIFF_BYTES) { truncated = true; break; }
    lines.push(hdr);
    bytes += hdr.length + 1;
    for (let j = 0; j < hk.lines.length; j++) {
      const ln = hk.lines[j];
      const prefix = ln.type === "add" ? "+" : ln.type === "del" ? "-" : " ";
      const row = prefix + ln.text;
      if (emitted >= MAX_DIFF_LINES || bytes + row.length + 1 > MAX_DIFF_BYTES) {
        truncated = true;
        break;
      }
      lines.push(row);
      bytes += row.length + 1;
      emitted++;
    }
  }
  if (truncated) lines.push("... (diff truncated)");
  return {
    status: diff.status,
    added: diff.added || 0,
    removed: diff.removed || 0,
    diffText: lines.join("\n"),
  };
}

export function getSyncHistory() {
  if (_historyCache === null) {
    const saved = store.get("syncHistory");
    _historyCache = Array.isArray(saved) ? saved.slice(0, MAX_HISTORY) : [];
  }
  return _historyCache.slice();
}

export function recordSyncHistory(raw) {
  if (!raw) return null;
  const list = getSyncHistory();
  let diffText = String(raw.diffText || raw.diff || "");
  if (diffText.length > MAX_DIFF_BYTES + 64) {
    diffText = diffText.slice(0, MAX_DIFF_BYTES) + "\n... (diff truncated)";
  }
  const item = {
    id: raw.id || (Date.now() + "-" + Math.random().toString(36).slice(2, 6)),
    ts: raw.ts || Date.now(),
    dir: raw.dir || "up",
    op: raw.op || "update",
    path: String(raw.path || ""),
    prevSha: shortSha(raw.prevSha || raw.prev_sha),
    newSha: shortSha(raw.newSha || raw.new_sha),
    added: Number(raw.added || 0),
    removed: Number(raw.removed || 0),
    diffText: diffText,
    durationMs: Number(raw.durationMs || raw.duration_ms || 0),
    source: String(raw.source || ""),
    detail: redactSecrets(raw.detail || raw.note || ""),
  };
  list.unshift(item);
  if (list.length > MAX_HISTORY) list.length = MAX_HISTORY;
  _historyCache = list;
  try {
    store.set("syncHistory", list);
  } catch (e) {
    // Trim diff bodies if localStorage is tight
    const slim = list.slice(0, 30).map(function (it) {
      return Object.assign({}, it, { diffText: it.diffText.slice(0, 1024) });
    });
    _historyCache = slim;
    try { store.set("syncHistory", slim); } catch (e2) { /* ignore */ }
  }
  notify();
  return item;
}

export function clearSyncHistory() {
  _historyCache = [];
  try { store.set("syncHistory", []); } catch (e) { /* ignore */ }
  notify();
}

export function renderDiffTextHtml(diffText) {
  const txt = String(diffText || "").trim();
  if (!txt) return '<p class="hint" style="margin:4px 0">无内容行改动记录。</p>';
  const lines = txt.split("\n");
  const rows = lines.map(function (line) {
    let cls = "";
    if (line.indexOf("@@") === 0) cls = "diff-hunk";
    else if (line[0] === "+") cls = "diff-add";
    else if (line[0] === "-") cls = "diff-del";
    return '<tr class="diff-line ' + cls + '"><td class="diff-code">' + esc(line) + "</td></tr>";
  });
  return '<div class="diff-table-wrap"><table class="diff-table"><tbody>' + rows.join("") + "</tbody></table></div>";
}

// Bridge hook so platform-android.js (loaded before ES modules) can record mirror debug & history events.
if (typeof window !== "undefined") {
  window.__pilogSyncLog = {
    debug: debugLog,
    record: recordSyncHistory,
    diff: formatDiffText,
    isDebug: isDebugEnabled,
  };
}
