import { SYNC_CFG_DEFAULT, GH_DEFAULT } from "../constants.js";
import { $, $$, esc, relTime, gitBlobSha1, toast } from "../utils.js";
import { computeUnifiedDiff, renderUnifiedDiffHtml } from "../diff.js";
import { cleanSlug, slugOf, catOf, buildFile, parseFile, effectiveView } from "../frontmatter.js";
import {
  store, state, isBlank, loadDraft, allLiveDrafts, stagedDrafts, saveNow, archiveLocalCopy, setDraftBlogPublish,
} from "../store.js";
import { assetsForDraft } from "../images.js";
import {
  GH, setGhTarget, repoSlugOf, tok, cloudTok, tokState, maskToken, GhError, ghReq, ghMsg, isTokenProblem,
} from "./credentials.js";
import {
  detectCloudBase, resolveCloudBase, hubConfigured, hubPing, hubPullHistory, hubPullTree, hubPullFile, hubUploadAssets, hubPushFile,
} from "./hub.js";
import {
  cleanVaultDir, ghVaultConfigured, ghVaultPing, ghVaultPullTree, ghVaultPullFile, ghVaultUploadAssets, ghVaultPushFile,
} from "./gh-vault.js";
import {
  remote, pk, invalidateBaselineCache, clearPkTree, renderPublish, preparePublishReview, loadRemote, pkStart, pkIdle,
} from "./gh-pr.js";
import {
  isDebugEnabled, setDebugEnabled, debugLog, getDebugLines, clearDebugLines, formatDebugText,
  formatTimeShort, shortSha, formatDiffText, getSyncHistory, recordSyncHistory, clearSyncHistory,
  renderDiffTextHtml, subscribeSyncLog,
} from "./history.js";

export let syncCfg = Object.assign({}, SYNC_CFG_DEFAULT);
export let syncQueue = {};
export const syncRT = {
  busy: false,
  pending: false,
  timer: 0,
  backoffTimer: 0,
  lastErr: "",
  lastOkAt: 0,
  lastReceipt: "",
  conflict: null,
  conflictSaved: {},
  remoteAssets: null,
  flushPromise: null,
  connInfo: { ok: false, url: "", head: "", rebuilding: false, lastBuildAt: 0, lastPingAt: 0, pingMs: 0 },
  historyTab: "local",
  remoteHistory: [],
  remoteHistoryErr: "",
  remoteHistoryLoading: false,
};

let _rmSource = "gh-pr";
let _rmVaultItems = [];

let _regHooks = {
  openDraft: function () {},
  showSheet: function () {},
  hideSheet: function () {},
  setView: function () {},
  renderStageStatus: function () {},
};

export function registerRegistryHooks(hooks) {
  Object.assign(_regHooks, hooks || {});
}

export function loadSyncCfg() {
  const saved = store.get("syncCfg");
  const cfg = Object.assign({}, SYNC_CFG_DEFAULT, saved || {});
  if (!saved) {
    const autoUrl = detectCloudBase();
    if (autoUrl) cfg.cloudUrl = autoUrl;
  }
  return cfg;
}

export function saveSyncCfg() {
  store.set("syncCfg", syncCfg);
  refreshConflict();
  setGhTarget(syncCfg.pubRepo, syncCfg.pubBase);
}

export function saveSyncQueue() {
  store.set("syncQueue", syncQueue);
}

const MAX_AUTO_TRIES = 3;

export function queueKeys() {
  return Object.keys(syncQueue).filter(function (k) { return syncQueue[k] && syncQueue[k].id; });
}

export function readyQueueKeys() {
  return queueKeys().filter(function (k) { return syncQueue[k].ready !== false; });
}

export function syncConfigured(cfg) {
  cfg = cfg || syncCfg;
  if (!cfg || cfg.mode === "off") return false;
  if (cfg.mode === "cloud") return hubConfigured(cfg);
  if (cfg.mode === "github") return ghVaultConfigured(cfg);
  return false;
}

export function isPubEnabled() {
  return syncCfg.pubEnabled !== false;
}

export function normVaultPath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  try { s = decodeURIComponent(s); } catch (e) { /* keep */ }
  const base = resolveCloudBase(syncCfg.cloudUrl);
  if (base) {
    try {
      const bp = new URL(base).pathname.replace(/^\/+|\/+$/g, "");
      let clean = s.replace(/^[a-z]+:\/\/[^/]+/i, "").replace(/[?#].*$/, "").replace(/\\/g, "/").replace(/^\/+/, "");
      if (bp && (clean.indexOf(bp + "/") === 0)) clean = clean.slice(bp.length + 1);
      s = clean;
    } catch (e) { /* keep */ }
  }
  s = s.replace(/^[a-z]+:\/\/[^/]+/i, "").replace(/[?#].*$/, "").replace(/\\/g, "/").replace(/^\/+/, "");
  s = s.replace(/\.html$/i, ".md");
  if (!/^(?:[^/]+\/)*[^/]+\.md$/i.test(s)) return "";
  if (s.split("/").some(function (p) { return !p || p[0] === "."; })) return "";
  return s;
}

function vaultSource(cfg) {
  return cfg.mode === "github"
    ? JSON.stringify(["github", cfg.ghRepo.trim().toLowerCase(), cfg.ghBranch || "main", cleanVaultDir(cfg.ghDir)])
    : JSON.stringify(["cloud", resolveCloudBase(cfg.cloudUrl)]);
}

function sameVault(v, cfg) {
  return v && v.mode === cfg.mode && (!v.source || v.source === vaultSource(cfg));
}

function liveDraft(id) {
  return state.cur && state.cur.id === id ? state.cur : loadDraft(id);
}

export function vaultPathOf(d, cfg = syncCfg) {
  d = d || state.cur;
  const cat = catOf(d);
  const slug = slugOf(d);
  const dir = cfg.mode === "github" ? cleanVaultDir(cfg.ghDir) : "";
  if (sameVault(d.vault, cfg) && d.vault.path && d.vault.cat === cat && d.vault.slug === slug && (d.vault.dir || "") === dir) {
    return d.vault.path;
  }
  const rel = (/^(books|curator|posts)(\/|$)/.test(cat) ? cat : "posts/" + cat) + "/" + slug + ".md";
  return (dir ? dir + "/" : "") + rel;
}

function conflictCopyPath(targetPath, localSha) {
  const prefix = syncCfg.mode === "github" ? cleanVaultDir(syncCfg.ghDir) : "";
  const rel = prefix && targetPath.indexOf(prefix + "/") === 0 ? targetPath.slice(prefix.length + 1) : targetPath;
  const stem = cleanSlug(rel.replace(/\.md$/i, "").split("/").pop()) || "note";
  const outRel = "conflicts/" + stem + "--conflict-" + String(localSha).slice(0, 7) + ".md";
  return (prefix ? prefix + "/" : "") + outRel;
}

function persistVaultMetaQuiet(draftId, updater) {
  const target = liveDraft(draftId);
  if (!target) return null;
  updater(target);
  store.set("d." + target.id, target);
  return target;
}

export function renderMoreSummary() {
  const t = tok.get();
  const staged = stagedDrafts().length;
  const parts = [];
  if (hubConfigured(syncCfg)) parts.push("Hub");
  if (ghVaultConfigured(syncCfg)) parts.push("Vault");
  if (isPubEnabled() && t && !tokState.bad) parts.push("博客 PR");
  const mc = $("#more-conn-s");
  if (mc) {
    if (syncRT.conflict) mc.textContent = "有冲突";
    else if (parts.length) mc.textContent = parts.join(" · ");
    else if (t && tokState.bad) mc.textContent = "令牌不可用";
    else if (syncCfg.mode !== "off") mc.textContent = "待配置";
    else mc.textContent = "未配置";
  }

  const dPubBadge = $("#d-pub-badge");
  if (dPubBadge) dPubBadge.textContent = staged ? staged + " 篇" : "";
  const ctaDot = $("#cta-dot");
  if (ctaDot) ctaDot.hidden = !(staged > 0 || queueKeys().length > 0);
  const ctaLabel = $("#cta-label");
  if (ctaLabel) ctaLabel.textContent = staged ? "交付 (" + staged + ")" : "导出";
}

export function renderSyncControls() {
  const ready = syncConfigured();
  const qn = queueKeys().length;
  const hasErr = !!(syncRT.conflict || syncRT.lastErr);
  const pubReady = isPubEnabled() && !!tok.get() && !tokState.bad;
  const pillBtn = $("#status-pill");
  if (pillBtn) pillBtn.classList.toggle("is-connected", ready || pubReady);

  const pill = $("#sync-pill");
  if (pill) {
    pill.hidden = syncCfg.mode === "off" && !qn && !hasErr;
    pill.classList.remove("is-ok", "is-sync", "is-pending", "is-err");
    if (syncRT.busy) { pill.classList.add("is-sync"); pill.innerHTML = "<i></i><span id=\"sync-pill-t\">同步中…</span>"; }
    else if (syncRT.conflict) { pill.classList.add("is-err"); pill.innerHTML = "<i></i><span id=\"sync-pill-t\">冲突</span>"; }
    else if (syncRT.lastErr && qn) { pill.classList.add("is-err"); pill.innerHTML = "<i></i><span id=\"sync-pill-t\">重试 " + qn + "</span>"; }
    else if (qn) { pill.classList.add("is-pending"); pill.innerHTML = "<i></i><span id=\"sync-pill-t\">待传 " + qn + "</span>"; }
    else if (ready && syncRT.lastErr) { pill.classList.add("is-err"); pill.innerHTML = "<i></i><span id=\"sync-pill-t\">异常</span>"; }
    else if (ready) { pill.classList.add("is-ok"); pill.innerHTML = "<i></i><span id=\"sync-pill-t\">" + (syncCfg.mode === "cloud" ? "Hub" : "Vault") + "</span>"; }
    else { pill.innerHTML = "<i></i><span id=\"sync-pill-t\">未连</span>"; }
  }

  const exRow = $("#sync-ex-row");
  const exBtn = $("#btn-sync-now");
  if (exRow && exBtn) {
    exRow.classList.toggle("is-set", ready && !hasErr);
    exRow.classList.toggle("is-bad", hasErr);
    $("#sync-ex-t").innerHTML = syncCfg.mode === "off"
      ? "同步：<b>未启用</b>"
      : (syncCfg.mode === "cloud" ? "Pinotes Hub：<b>" + esc(syncCfg.cloudUrl || "/") + "</b>" : "GitHub Vault：<b>" + esc(syncCfg.ghRepo || "未填") + "</b>") +
        (ready ? "" : " · 未就绪") + (qn ? " · 待传 " + qn : "");
    exBtn.disabled = !ready || syncRT.busy;
    $("#sync-now-sub").textContent = state.cur ? vaultPathOf(state.cur) : "未启用";
    $("#sync-now-b").textContent = syncRT.busy ? "…" : !ready ? "OFF" : "SYNC";
  }

  renderExportConnectors();
  renderMoreSummary();
}

export function renderExportConnectors() {
  const isVaultSpace = document.documentElement.classList.contains("is-vault");
  const vNote = $("#deliver-vault-note");
  const syncBox = $("#deliver-sync-box");
  const blogBox = $("#deliver-blog-box");
  const emptyConn = $("#deliver-empty-conn");
  if (!syncBox || !blogBox || !emptyConn) return;

  if (isVaultSpace) {
    if (vNote) vNote.hidden = false;
    syncBox.hidden = true;
    blogBox.hidden = true;
    emptyConn.hidden = true;
    return;
  }

  if (vNote) vNote.hidden = true;
  const showSync = syncCfg.mode !== "off";
  const showBlog = isPubEnabled();
  syncBox.hidden = !showSync;
  blogBox.hidden = !showBlog;

  const hasPat = !!tok.get() && !tokState.bad;
  emptyConn.hidden = showSync || hasPat;

  const cur = state.cur;
  const curStage = $("#deliver-cur-stage");
  const curHint = $("#deliver-cur-hint");
  if (curStage && cur) curStage.checked = !!cur.blogPublish;
  if (curHint && cur) {
    curHint.textContent = cur.blogPublish ? "已加入待发清单" : "默认不发布到博客";
  }

  const staged = stagedDrafts();
  const pubBadge = $("#deliver-pub-badge");
  if (pubBadge) {
    pubBadge.textContent = staged.length + " 篇 ›";
    pubBadge.classList.toggle("hl", staged.length > 0);
  }
  const pubSub = $("#deliver-pub-sub");
  if (pubSub) {
    pubSub.textContent = hasPat ? (repoSlugOf(GH) + "@" + GH.base) : "未配置 GitHub 令牌";
  }
}

export function renderTokenSection() {
  const t = tok.get();
  const w = tok.where();
  const st = $("#tok-state");
  const wh = $("#tok-where");
  if (st) st.innerHTML = t ? "<b>" + esc(maskToken(t)) + "</b>" : "未设置";
  if (wh) {
    wh.textContent = !t
      ? "用于 GitHub Vault 与博客 PR"
      : (w === "local" ? "本设备记住" : "仅本次会话") +
        (tokState.bad ? " · 不可用" : tokState.ok ? " · 已验证" : "");
  }
  const rem = $("#tok-remember");
  if (rem) rem.checked = w === "local";
  const tin = $("#tok-in");
  if (tin) tin.value = "";
}

function tokMsg(kind, html) {
  const el = $("#tok-msg");
  if (el) el.innerHTML = html ? '<p class="note ' + kind + '">' + html + "</p>" : "";
}

function renderSyncMsg(kind, html) {
  const box = $("#sync-msg");
  if (!box) return;
  box.innerHTML = html ? '<p class="note' + (kind === "ok" ? " ok" : kind === "bad" ? " bad" : "") + '">' + html + "</p>" : "";
}

// Conflicts belong to drafts. A later success on a different article cannot clear them.
function refreshConflict() {
  const conflicts = allLiveDrafts().filter(x => sameVault(x.vault, syncCfg) && x.vault.conflict);
  const d = conflicts.find(x => x.id === state.cur?.id) || conflicts[0];
  syncRT.conflict = d ? { ...d.vault.conflict, id: d.id } : null;
}

function renderSyncConflictMsg(cf) {
  const box = $("#sync-conflict");
  const d = cf && liveDraft(cf.id);
  if (!d) { box.innerHTML = ""; return; }
  const diff = computeUnifiedDiff(cf.remoteContent, buildFile(d), 2);
  box.innerHTML = '<div class="note bad"><b>同步已暂停 · ' + esc(d.title || cf.path) +
    '</b><br><code>' + esc(cf.path) + '</code>' +
    '<details><summary>查看差异（− 远端 / + 本机）</summary>' + renderUnifiedDiffHtml(diff) + '</details>' +
    '<button class="pbtn" id="btn-sync-use-remote">保留副本，采用远端</button> ' +
    '<button class="pbtn" id="btn-sync-force-push">采用本机</button></div>';
}

export function renderConnectorsSheet() {
  refreshConflict();
  renderTokenSection();

  const hubActive = syncCfg.mode === "cloud";
  const ghvActive = syncCfg.mode === "github";
  const ghprActive = isPubEnabled();
  const qn = queueKeys().length;

  const hubOnEl = $("#conn-hub-on");
  const ghvOnEl = $("#conn-ghv-on");
  const ghprOnEl = $("#conn-ghpr-on");
  if (hubOnEl) hubOnEl.checked = hubActive;
  if (ghvOnEl) ghvOnEl.checked = ghvActive;
  if (ghprOnEl) ghprOnEl.checked = ghprActive;

  $("#sync-cloud-url").value = syncCfg.cloudUrl || "";
  $("#sync-cloud-tok").value = "";
  $("#sync-cloud-tok").placeholder = cloudTok.get() ? "已保存（" + maskToken(cloudTok.get()) + "），留空保持不变" : "粘贴 PINOTES_SYNC_TOKEN";
  $("#sync-remember").checked = cloudTok.where() !== "session";

  $("#sync-gh-repo").value = syncCfg.ghRepo || "";
  $("#sync-gh-branch").value = syncCfg.ghBranch || "main";
  $("#sync-gh-dir").value = syncCfg.ghDir || "";

  $("#pub-gh-repo").value = syncCfg.pubRepo || (GH_DEFAULT.owner + "/" + GH_DEFAULT.repo);
  $("#pub-gh-base").value = syncCfg.pubBase || GH_DEFAULT.base;
  $("#sync-auto").checked = syncCfg.auto !== false;

  const hubReady = hubConfigured(syncCfg);
  const hubCard = $("#card-conn-hub");
  const hubBadge = $("#conn-hub-badge");
  const hubSub = $("#conn-hub-sub");
  if (hubCard) {
    hubCard.classList.toggle("is-on", hubReady);
    hubCard.classList.toggle("is-bad", hubActive && !!syncRT.lastErr);
    if (hubActive) hubCard.open = true;
  }
  if (hubBadge) {
    hubBadge.textContent = hubReady ? (qn ? "Q:" + qn : "ON") : hubActive ? "WAIT" : "OFF";
    hubBadge.className = "badge" + (hubReady ? " ok" : "");
  }
  if (hubSub) {
    hubSub.textContent = hubActive
      ? (hubReady ? ((syncCfg.cloudUrl || "/") + (syncRT.lastOkAt ? " · " + relTime(syncRT.lastOkAt) : "")) : "待填地址与 Token")
      : "云端笔记同步";
  }

  const ghvReady = ghVaultConfigured(syncCfg);
  const ghvCard = $("#card-conn-ghv");
  const ghvBadge = $("#conn-ghv-badge");
  const ghvSub = $("#conn-ghv-sub");
  if (ghvCard) {
    ghvCard.classList.toggle("is-on", ghvReady);
    ghvCard.classList.toggle("is-bad", ghvActive && (!!tokState.bad || !!syncRT.lastErr));
    if (ghvActive) ghvCard.open = true;
  }
  if (ghvBadge) {
    ghvBadge.textContent = ghvReady ? (qn ? "Q:" + qn : "ON") : ghvActive ? "WAIT" : "OFF";
    ghvBadge.className = "badge" + (ghvReady ? " ok" : "");
  }
  if (ghvSub) {
    ghvSub.textContent = ghvActive
      ? (ghvReady ? (syncCfg.ghRepo + "@" + (syncCfg.ghBranch || "main")) : "待填仓库与令牌")
      : "直写仓库分支";
  }

  const ghprReady = ghprActive && !!tok.get() && !tokState.bad;
  const ghprCard = $("#card-conn-ghpr");
  const ghprBadge = $("#conn-ghpr-badge");
  const ghprSub = $("#conn-ghpr-sub");
  if (ghprCard) {
    ghprCard.classList.toggle("is-on", ghprReady);
    ghprCard.classList.toggle("is-bad", ghprActive && !!tokState.bad);
  }
  if (ghprBadge) {
    ghprBadge.textContent = !ghprActive ? "OFF" : ghprReady ? "ON" : "LOCKED";
    ghprBadge.className = "badge" + (ghprReady ? " ok" : "");
  }
  if (ghprSub) {
    ghprSub.textContent = ghprActive ? (repoSlugOf(GH) + "@" + GH.base) : "已关闭";
  }

  renderSyncConflictMsg(syncRT.conflict);
  if (syncRT.lastErr) renderSyncMsg("bad", esc(syncRT.lastErr));
  renderSyncStatusCard();
  renderSyncHistory();
  renderSyncDebug();
  renderSyncControls();
}

function renderSyncStatusCard() {
  const card = $("#sync-status-card");
  if (!card) return;
  const ready = syncConfigured();
  const hasErr = !!(syncRT.conflict || syncRT.lastErr);
  const qn = queueKeys().length;
  card.classList.toggle("is-ok", ready && !hasErr);
  card.classList.toggle("is-bad", hasErr);

  const titleEl = $("#sync-st-title");
  const headEl = $("#sync-st-head");
  const subEl = $("#sync-st-sub");
  if (!ready) {
    if (titleEl) titleEl.textContent = syncCfg.mode === "off" ? "未启用同步" : "配置未完成";
    if (headEl) headEl.textContent = "";
    if (subEl) subEl.textContent = "在上方启用并保存 Pinotes Hub 或 GitHub Vault 后可查看连接回执与历史。";
    return;
  }

  const target = syncCfg.mode === "cloud" ? (syncCfg.cloudUrl || "/") : (syncCfg.ghRepo + "@" + (syncCfg.ghBranch || "main"));
  const ci = syncRT.connInfo || {};
  if (titleEl) {
    if (syncRT.busy) titleEl.textContent = "同步中 · " + target;
    else if (hasErr) titleEl.textContent = "同步异常 · " + target;
    else if (ci.ok || syncRT.lastOkAt) titleEl.textContent = "已连接 · " + target;
    else titleEl.textContent = "已配置（未测试） · " + target;
  }
  if (headEl) {
    headEl.textContent = ci.head ? "HEAD " + shortSha(ci.head) : (qn ? "待传 " + qn : "");
  }
  const bits = [];
  if (syncRT.lastOkAt) bits.push("最近成功 " + formatTimeShort(syncRT.lastOkAt));
  if (ci.lastPingAt && ci.pingMs) bits.push("延迟 " + ci.pingMs + "ms");
  if (qn) bits.push("待传 " + qn + " 篇");
  else bits.push("队列已清空");
  if (syncRT.lastReceipt) bits.push("最近回执：" + syncRT.lastReceipt);
  if (ci.rebuilding) bits.push("服务端后台渲染中");
  if (subEl) subEl.textContent = bits.join(" · ");
}

function dirMeta(dir) {
  if (dir === "down") return { cls: "is-down", text: "↓ 远端→本地" };
  if (dir === "local") return { cls: "is-local", text: "⇄ 文件夹→应用" };
  if (dir === "git") return { cls: "is-local", text: "⎇ 远端 Git" };
  return { cls: "is-up", text: "↑ 本地→远端" };
}

function opMeta(op) {
  switch (op) {
    case "create": return { text: "新建", bad: false };
    case "update": return { text: "更新", bad: false };
    case "delete": return { text: "删除", bad: false };
    case "conflict": return { text: "冲突", bad: true };
    case "skip": return { text: "跳过", bad: true };
    case "error": return { text: "失败", bad: true };
    case "asset": return { text: "附件", bad: false };
    case "unchanged": return { text: "无变更", bad: false };
    default: return { text: op || "更新", bad: false };
  }
}

const HISTORY_PAGE_SIZE = 5;

export function renderSyncHistory() {
  const box = $("#sync-history-list");
  if (!box) return;
  const tab = syncRT.historyTab || "local";
  $$("#sh-tab button[data-sh-tab]").forEach(function (b) {
    b.setAttribute("aria-pressed", String(b.dataset.shTab === tab));
  });
  const clearBtn = $("#btn-sh-clear");
  if (clearBtn) clearBtn.hidden = tab !== "local";

  if (tab === "remote") {
    if (syncRT.remoteHistoryLoading) {
      box.innerHTML = '<p class="hint">正在读取远端收件记录…</p>';
      return;
    }
    if (syncRT.remoteHistoryErr) {
      box.innerHTML = '<p class="note bad">' + esc(syncRT.remoteHistoryErr) + "</p>";
      return;
    }
  }

  const rawItems = tab === "remote" ? (syncRT.remoteHistory || []) : getSyncHistory();
  if (!rawItems.length) {
    syncRT.historyPage = 1;
    box.innerHTML = '<p class="hint">' + (tab === "remote" ? "远端暂无同步历史记录（点击「刷新」读取）。" : "暂无本机同步更新记录。") + "</p>";
    return;
  }

  const totalPages = Math.max(1, Math.ceil(rawItems.length / HISTORY_PAGE_SIZE));
  const page = Math.max(1, Math.min(syncRT.historyPage || 1, totalPages));
  syncRT.historyPage = page;
  const pageItems = rawItems.slice((page - 1) * HISTORY_PAGE_SIZE, page * HISTORY_PAGE_SIZE);

  const itemsHtml = pageItems.map(function (it) {
    const d = dirMeta(tab === "remote" ? (it.dir === "git" ? "git" : "up") : it.dir);
    const o = opMeta(it.op);
    const add = Number(it.added || 0);
    const del = Number(it.removed || 0);
    const statHtml = (add || del)
      ? '<span class="sh-stat">' + (add ? '<span class="add">+' + add + "</span>" : "") + (del ? '<span class="del">-' + del + "</span>" : "") + "</span>"
      : "";
    const ms = Number(it.durationMs || it.duration_ms || 0);
    const timeStr = formatTimeShort(it.ts) + (ms ? " · " + ms + "ms" : "");
    const pSha = shortSha(it.prevSha || it.prev_sha);
    const nSha = shortSha(it.newSha || it.new_sha);
    const shaStr = (pSha && nSha && pSha !== nSha) ? (pSha + "→" + nSha) : (nSha || pSha || "");
    const diffText = it.diffText || it.diff || "";
    const detail = it.detail || it.note || "";
    const srcTag = it.client ? ("来源: " + it.client) : (it.source ? ("触发: " + it.source) : "");
    const noteLine = [srcTag, detail].filter(Boolean).join(" · ");
    return '<details class="sh-item"><summary>' +
      '<div class="sh-row1"><span class="sh-dir ' + d.cls + '">' + d.text + "</span>" +
      '<span class="sh-op' + (o.bad ? " is-bad" : "") + '">' + esc(o.text) + "</span>" +
      statHtml + '<span class="sh-time">' + esc(timeStr) + "</span></div>" +
      '<div class="sh-row2"><span class="sh-path">' + esc(it.path || "(unknown)") + "</span>" +
      (shaStr ? '<span class="sh-sha">' + esc(shaStr) + "</span>" : "") + "</div>" +
      '</summary><div class="sh-body">' +
      (noteLine ? '<p class="sh-note">' + esc(noteLine) + "</p>" : "") +
      renderDiffTextHtml(diffText) +
      "</div></details>";
  }).join("");

  const pagerHtml = totalPages > 1
    ? '<div class="sh-pager" id="sync-history-pager">' +
      '<button class="sh-mini" type="button" data-sh-page="prev"' + (page <= 1 ? " disabled" : "") + '>‹ 上一页</button>' +
      '<span class="sh-pg-info">' + page + " / " + totalPages + " · 共 " + rawItems.length + " 条</span>" +
      '<button class="sh-mini" type="button" data-sh-page="next"' + (page >= totalPages ? " disabled" : "") + '>下一页 ›</button>' +
      "</div>"
    : "";

  box.innerHTML = itemsHtml + pagerHtml;
}

export function renderSyncDebug() {
  const sw = $("#sync-debug");
  const box = $("#sync-debug-box");
  const pre = $("#sync-debug-pre");
  const cnt = $("#sync-debug-cnt");
  const on = isDebugEnabled();
  if (sw) sw.checked = on;
  if (box) box.hidden = !on;
  if (!on) return;
  const lines = getDebugLines();
  if (cnt) cnt.textContent = lines.length + " 条日志";
  if (pre) {
    pre.textContent = formatDebugText();
    pre.scrollTop = pre.scrollHeight;
  }
}

export async function loadRemoteHistory(limit) {
  if (!hubConfigured(syncCfg)) {
    syncRT.remoteHistory = [];
    syncRT.remoteHistoryErr = "仅 Pinotes Cloud Hub 支持查询远端收件记录。";
    renderSyncHistory();
    return [];
  }
  syncRT.remoteHistoryLoading = true;
  syncRT.remoteHistoryErr = "";
  renderSyncHistory();
  try {
    const res = await hubPullHistory(syncCfg.cloudUrl, limit || 50);
    syncRT.remoteHistory = (res && Array.isArray(res.entries)) ? res.entries : [];
    syncRT.remoteHistoryErr = "";
    if (res && res.head) {
      syncRT.connInfo.ok = true;
      syncRT.connInfo.head = res.head;
      syncRT.connInfo.rebuilding = !!res.rebuilding;
      syncRT.connInfo.lastBuildAt = res.last_build_at || 0;
    }
    debugLog("HIST", "loaded remote history: " + syncRT.remoteHistory.length + " entries");
    return syncRT.remoteHistory;
  } catch (e) {
    syncRT.remoteHistory = [];
    syncRT.remoteHistoryErr = "读取远端记录失败：" + ((e && e.message) || e);
    debugLog("ERR", "load remote history failed");
    return [];
  } finally {
    syncRT.remoteHistoryLoading = false;
    renderSyncStatusCard();
    renderSyncHistory();
  }
}

function readConnectorsInputs() {
  const hubOn = $("#conn-hub-on").checked;
  const ghvOn = $("#conn-ghv-on").checked;
  syncCfg.mode = hubOn ? "cloud" : ghvOn ? "github" : "off";
  syncCfg.cloudUrl = $("#sync-cloud-url").value.trim().replace(/\/+$/, "");
  syncCfg.ghRepo = $("#sync-gh-repo").value.trim();
  syncCfg.ghBranch = $("#sync-gh-branch").value.trim() || "main";
  syncCfg.ghDir = cleanVaultDir($("#sync-gh-dir").value);
  syncCfg.pubEnabled = $("#conn-ghpr-on").checked;
  syncCfg.pubRepo = $("#pub-gh-repo").value.trim() || (GH_DEFAULT.owner + "/" + GH_DEFAULT.repo);
  syncCfg.pubBase = $("#pub-gh-base").value.trim() || GH_DEFAULT.base;
  syncCfg.auto = $("#sync-auto").checked;

  const typedTok = $("#sync-cloud-tok").value.trim();
  if (typedTok) cloudTok.set(typedTok, $("#sync-remember").checked);
  else if (cloudTok.get()) cloudTok.set(cloudTok.get(), $("#sync-remember").checked);
  saveSyncCfg();
}

async function syncUploadAssets(d, cfg) {
  const pics = assetsForDraft(d);
  if (!pics.length) return;
  if (cfg.mode === "cloud") return hubUploadAssets(cfg.cloudUrl, pics, syncRT);
  return ghVaultUploadAssets(cfg.ghRepo, cfg.ghBranch, cfg.ghDir, pics);
}

async function syncOneEntry(entry, opts) {
  opts = opts || {};
  const started = Date.now();
  const cfg = Object.assign({}, syncCfg);
  if (!syncConfigured(cfg)) return { ok: false, reason: "unconfigured" };
  const d = liveDraft(entry.id);
  if ((entry.destination && entry.destination !== vaultSource(cfg)) || d?.backupOf || (d?.vault && !sameVault(d.vault, cfg))) {
    syncDropDraft(entry.id);
    return { ok: false, reason: "detached" };
  }
  if (!d || isBlank(d)) { delete syncQueue[entry.id]; saveSyncQueue(); return { ok: true, skipped: "blank" }; }
  const targetPath = vaultPathOf(d, cfg);
  const conflict = sameVault(d.vault, cfg) && d.vault.conflict;
  const resolving = conflict && opts.resolveId === d.id && conflict.remoteSha && conflict.path === targetPath;
  if (conflict && !resolving) {
    syncDropDraft(d.id);
    return { ok: false, reason: "conflict", conflict };
  }
  const snapCat = catOf(d);
  const snapSlug = slugOf(d);
  const curDir = cfg.mode === "github" ? cleanVaultDir(cfg.ghDir) : "";
  const content = buildFile(d);
  const localSha = await gitBlobSha1(content);
  if (syncQueue[d.id] !== entry || vaultSource(cfg) !== vaultSource(syncCfg)) return { ok: false, reason: "changed" };
  const hasSameTarget = sameVault(d.vault, cfg) && d.vault.path === targetPath;
  const prevSha = (hasSameTarget && d.vault.sha) ? d.vault.sha : "";
  if (!resolving && hasSameTarget && (d.vault.localSha || d.vault.sha) === localSha && !entry.prevPath) {
    persistVaultMetaQuiet(d.id, live => { live.syncDirty = buildFile(live) !== content; });
    debugLog("SYNC", "skip unchanged", { sha: shortSha(localSha) });
    delete syncQueue[entry.id];
    saveSyncQueue();
    return { ok: true, unchanged: true, sha: localSha, path: targetPath };
  }

  debugLog("SYNC", "push start", {
    source: opts.source || entry.source || "sync",
    localSha: shortSha(localSha),
    baseSha: shortSha(prevSha),
    force: !!resolving,
  });

  await syncUploadAssets(d, cfg);
  if (syncQueue[d.id] !== entry || vaultSource(cfg) !== vaultSource(syncCfg)) return { ok: false, reason: "changed" };
  const baseSha = resolving ? conflict.remoteSha : prevSha;
  const cPath = conflictCopyPath(targetPath, localSha);
  const pushOpts = {
    targetPath: targetPath,
    content: content,
    localSha: localSha,
    baseSha: baseSha,
    conflictCopyPath: cPath,
    alreadySavedConflict: !!(d.vault && d.vault.conflict && d.vault.conflict.localSha === localSha),
    prevPath: entry.prevPath,
    prevSha: entry.prevSha,
    syncRT: syncRT,
  };

  const out = cfg.mode === "cloud"
    ? await hubPushFile(cfg.cloudUrl, pushOpts)
    : await ghVaultPushFile(cfg.ghRepo, cfg.ghBranch, pushOpts);

  if (out.conflict) {
    const cf = out.conflict;
    const ms = Date.now() - started;
    const df = formatDiffText(cf.remoteContent || "", content);
    syncRT.lastErr = "";
    debugLog("CONFLICT", "remote version changed", {
      remoteSha: shortSha(cf.remoteSha),
      localSha: shortSha(localSha),
      ms: ms,
    });
    recordSyncHistory({
      dir: "up",
      op: "conflict",
      path: targetPath,
      prevSha: cf.remoteSha || baseSha,
      newSha: localSha,
      added: df.added,
      removed: df.removed,
      diffText: df.diffText,
      durationMs: ms,
      source: opts.source || entry.source || "sync",
      detail: "远端并发修改，已保存冲突副本 " + cf.savedAs,
    });
    persistVaultMetaQuiet(entry.id, function (live) {
      live.vault = { ...live.vault, path: targetPath, sha: prevSha, cat: snapCat, slug: snapSlug,
        mode: cfg.mode, source: vaultSource(cfg), dir: curDir, conflict: cf };
    });
    delete syncQueue[entry.id];
    saveSyncQueue();
    refreshConflict();
    return { ok: false, reason: "conflict", conflict: cf };
  }

  const remoteSha = out.sha || localSha;
  const ms = Date.now() - started;
  syncRT.lastErr = "";
  syncRT.lastOkAt = Date.now();
  syncRT.connInfo.ok = true;
  syncRT.connInfo.url = cfg.mode === "cloud" ? (cfg.cloudUrl || "/") : cfg.ghRepo;
  syncRT.lastReceipt = "↑ " + targetPath + " (" + shortSha(remoteSha) + ") · " + ms + "ms";

  let movedInFlight = false;
  persistVaultMetaQuiet(entry.id, function (live) {
    movedInFlight = buildFile(live) !== content || vaultPathOf(live) !== targetPath;
    live.syncDirty = movedInFlight;
    live.vault = { source: vaultSource(cfg), localSha, path: targetPath, sha: remoteSha, cat: snapCat, slug: snapSlug, mode: cfg.mode, dir: curDir, syncedAt: Date.now(), conflict: null };
  });
  if (!movedInFlight) delete syncQueue[entry.id];
  else if (syncQueue[entry.id]) {
    const renamed = vaultPathOf(liveDraft(entry.id), cfg) !== targetPath;
    Object.assign(syncQueue[entry.id], { prevPath: renamed ? targetPath : "", prevSha: renamed ? remoteSha : "", tries: 0, nextAt: 0 });
  }
  if (resolving) refreshConflict();
  saveSyncQueue();

  if (!out.unchanged) {
    let diffText = out.diff || "";
    let added = out.added || 0;
    let removed = out.removed || 0;
    let op = out.op || (prevSha ? "update" : "create");
    if (!diffText && !prevSha) {
      const df = formatDiffText("", content);
      diffText = df.diffText;
      added = df.added;
      removed = df.removed;
    }
    recordSyncHistory({
      dir: "up",
      op: op,
      path: targetPath,
      prevSha: out.prevSha || prevSha,
      newSha: remoteSha,
      added: added,
      removed: removed,
      diffText: diffText,
      durationMs: ms,
      source: opts.source || entry.source || "sync",
      detail: resolving ? "强制覆盖远端" : "",
    });
  }
  debugLog("SYNC", "push ok (" + ms + "ms)", {
    op: out.op || (out.unchanged ? "unchanged" : "update"),
    sha: shortSha(remoteSha),
    added: out.added || 0,
    removed: out.removed || 0,
  });
  return { ok: true, path: targetPath, sha: remoteSha, durationMs: ms, unchanged: !!out.unchanged };
}

function scheduleBackoff() {
  clearTimeout(syncRT.backoffTimer);
  if (navigator.onLine === false) return;
  let soonest = Infinity;
  readyQueueKeys().forEach(function (k) {
    const ent = syncQueue[k];
    if (!ent || ent.exhausted || (ent.tries || 0) > MAX_AUTO_TRIES) return;
    const n = ent.nextAt || 0;
    if (n > 0 && n < soonest) soonest = n;
  });
  if (!isFinite(soonest)) return;
  syncRT.backoffTimer = setTimeout(function () { syncFlush(); }, Math.max(500, soonest - Date.now()));
}

export async function syncFlush(opts) {
  opts = opts || {};
  if (!syncConfigured()) { renderSyncControls(); return { ok: false, reason: "unconfigured" }; }
  if (syncRT.busy) {
    if (opts.force || readyQueueKeys().length) syncRT.pending = true;
    return syncRT.flushPromise;
  }
  const now = Date.now();
  const allIds = queueKeys().filter(id => !opts.resolveId || id === opts.resolveId);
  if (opts.force) {
    allIds.forEach(function (id) {
      if (syncQueue[id]) {
        syncQueue[id].ready = true;
        syncQueue[id].exhausted = false;
        syncQueue[id].tries = 0;
        syncQueue[id].nextAt = 0;
      }
    });
  } else if (opts.resetBackoff) {
    readyQueueKeys().forEach(function (id) {
      if (syncQueue[id]) {
        syncQueue[id].exhausted = false;
        syncQueue[id].tries = 0;
        syncQueue[id].nextAt = 0;
      }
    });
  }
  const eligible = allIds.filter(function (id) {
    const ent = syncQueue[id];
    if (!ent) return false;
    if (opts.force) return true;
    if (ent.ready === false || ent.exhausted) return false;
    if (ent.nextAt && ent.nextAt > now) return false;
    return true;
  });
  if (!eligible.length) {
    renderSyncControls();
    return { ok: !syncRT.lastErr && !syncRT.conflict, results: [], skipped: true };
  }

  syncRT.busy = true;
  syncRT.pending = false;
  renderSyncControls();
  const results = [];
  syncRT.flushPromise = (async function () {
    try {
      for (let i = 0; i < eligible.length; i++) {
        const ent = syncQueue[eligible[i]];
        if (!ent) continue;
        const dSnap = state.cur && state.cur.id === ent.id ? state.cur : loadDraft(ent.id);
        const failPath = dSnap ? vaultPathOf(dSnap) : ent.id;
        try {
          results.push(await syncOneEntry(ent, opts));
        } catch (e) {
          const st = (e && e.status) || 0;
          if (st === 401 || st === 403 || st === 404) {
            syncRT.lastErr = "同步鉴权或目标不可用（HTTP " + st + "）：" + (e.message || "");
            debugLog("ERR", "push auth/target failed", { status: st });
            recordSyncHistory({
              dir: "up", op: "error", path: failPath,
              source: opts.source || ent.source || "sync",
              detail: syncRT.lastErr,
            });
            break;
          }
          ent.tries = (ent.tries || 0) + 1;
          if (navigator.onLine === false) {
            ent.nextAt = 0;
            syncRT.lastErr = "网络不可用，待联网后自动同步";
            saveSyncQueue();
          } else if (ent.tries <= MAX_AUTO_TRIES) {
            const wait = 2000 * Math.pow(3, ent.tries - 1);
            ent.nextAt = Date.now() + wait;
            syncRT.lastErr = st ? "同步失败（HTTP " + st + "），稍后重试" : "网络波动，稍后重试";
            saveSyncQueue();
            scheduleBackoff();
          } else {
            ent.exhausted = true;
            ent.nextAt = 0;
            syncRT.lastErr = "连续同步失败，已暂停自动重试（点击同步可重试）";
            saveSyncQueue();
          }
          debugLog("ERR", "push error", { status: st, tries: ent.tries });
          recordSyncHistory({
            dir: "up", op: "error", path: failPath,
            source: opts.source || ent.source || "sync",
            detail: syncRT.lastErr + (e && e.message ? " (" + e.message + ")" : ""),
          });
        }
      }
      return { ok: !syncRT.lastErr && !syncRT.conflict, results: results };
    } finally {
      syncRT.busy = false;
      syncRT.flushPromise = null;
      renderSyncControls();
      const connSheet = $("#sheet-connectors");
      if (connSheet && connSheet.classList.contains("is-open")) renderConnectorsSheet();
      if (syncRT.pending && readyQueueKeys().length && navigator.onLine !== false) {
        syncRT.pending = false;
        syncFlush();
      }
    }
  })();
  return syncRT.flushPromise;
}

export function syncEnqueue(d, opts) {
  opts = opts || {};
  if (!d || d.backupOf || isBlank(d) || document.documentElement.classList.contains("is-vault")) return false;
  if (!syncConfigured()) return false;
  if (d.vault && !sameVault(d.vault, syncCfg)) {
    if (opts.immediate) toast("稿件属于其他笔记库，请切回原连接");
    return false;
  }
  if (d.vault?.conflict && !opts.forceOverwrite) {
    if (opts.immediate) refreshConflict();
    return false;
  }
  const target = vaultPathOf(d);
  const movedPath = sameVault(d.vault, syncCfg) && d.vault.path !== target ? d.vault.path : "";
  const movedSha = movedPath ? d.vault.sha : "";
  const isReady = !!(opts.immediate || opts.ready);
  syncQueue[d.id] = {
    id: d.id,
    destination: vaultSource(syncCfg),
    tries: 0,
    nextAt: 0,
    exhausted: false,
    ready: isReady,
    queuedAt: Date.now(),
    prevPath: movedPath,
    prevSha: movedSha,
  };
  saveSyncQueue();
  renderSyncControls();
  clearTimeout(syncRT.timer);
  if (opts.immediate) syncFlush({ force: true, resolveId: opts.forceOverwrite ? d.id : null });
  else if (isReady) syncFlush();
  return true;
}

export function syncScheduleDraft(d, opts) {
  if (!syncConfigured() || syncCfg.auto === false) { renderSyncControls(); return; }
  syncEnqueue(d, { immediate: false, ready: !!(opts && opts.ready) });
}

export function syncCommitDraft(d, opts) {
  opts = opts || {};
  if (!syncConfigured() || syncCfg.auto === false) {
    renderSyncControls();
    return Promise.resolve({ ok: false, reason: "auto-off" });
  }
  let promoted = false;
  if (opts.all) {
    queueKeys().forEach(function (id) {
      const ent = syncQueue[id];
      if (!ent) return;
      ent.ready = true;
      ent.exhausted = false;
      ent.tries = 0;
      ent.nextAt = 0;
      promoted = true;
    });
  } else if (d && d.id) {
    const ent = syncQueue[d.id];
    if (ent) {
      ent.ready = true;
      ent.exhausted = false;
      ent.tries = 0;
      ent.nextAt = 0;
      promoted = true;
    } else if (opts.always) {
      return syncEnqueue(d, { immediate: true })
        ? (syncRT.flushPromise || Promise.resolve({ ok: true }))
        : Promise.resolve({ ok: false, reason: "skipped" });
    }
  }
  if (!promoted) {
    renderSyncControls();
    return Promise.resolve({ ok: true, skipped: true });
  }
  saveSyncQueue();
  renderSyncControls();
  if (navigator.onLine === false) return Promise.resolve({ ok: false, reason: "offline" });
  return syncFlush();
}

export function syncDropDraft(id) {
  if (syncRT.conflict && syncRT.conflict.id === id) refreshConflict();
  if (syncQueue[id]) {
    delete syncQueue[id];
    saveSyncQueue();
    renderSyncControls();
  }
}

export function fromVaultRemote(text, relPath, sha, modeOverride) {
  text = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cleanRel = normVaultPath(relPath) || relPath;
  const parts = cleanRel.split("/");
  const name = parts.pop();
  const d = parseFile(text, name);
  const useMode = modeOverride || (syncCfg.mode === "off" ? "cloud" : syncCfg.mode);
  const prefix = useMode === "github" ? cleanVaultDir(syncCfg.ghDir) : "";
  let dir = parts.join("/");
  if (prefix && (dir === prefix || dir.indexOf(prefix + "/") === 0)) dir = dir.slice(prefix.length).replace(/^\/+/, "");
  d.category = dir ? dir.replace(/^posts\//, "") : "toy";
  if (name === "nav.md" && !d.title) d.title = "导航索引";
  d.blogPublish = false;
  d.vault = {
    path: cleanRel,
    sha: sha,
    cat: catOf(d),
    slug: slugOf(d),
    mode: useMode,
    source: vaultSource({ ...syncCfg, mode: useMode }),
    dir: prefix,
    syncedAt: Date.now(),
    conflict: null,
  };
  return d;
}

// Only explicit bindings identify legacy duplicates. Titles and generated slugs
// are not sufficient evidence. Keep every body, including identical versions.
function recoverDuplicatePaths() {
  const owners = new Map();
  const rank = d => [d.id === state.index.active, !!syncQueue[d.id], !!d.vault.conflict,
    !d.archived, !!d.pinned].map(Number).join("");
  for (const d of allLiveDrafts()) {
    const v = d.vault;
    if (!v?.path || d.backupOf || !sameVault(v, syncCfg)) continue;
    const key = v.path;
    const other = owners.get(key);
    if (!other) { owners.set(key, d); continue; }
    const keep = rank(d) > rank(other) ? d : other;
    const copy = keep === d ? other : d;
    owners.set(key, keep);
    delete syncQueue[copy.id];
    try {
      archiveLocalCopy(copy, key, true);
      saveSyncQueue();
      toast("同路径稿件已保留在归档中：" + key);
    } catch (e) {
      toast("存储空间不足，已暂停重复稿上传");
    }
  }
}

function findArticle(path, cfg) {
  const drafts = allLiveDrafts().filter(d => !d.backupOf);
  return drafts.find(d => sameVault(d.vault, cfg) && d.vault.path === path)
    || drafts.find(d => !d.vault && !isBlank(d) && vaultPathOf(d, cfg) === path);
}

// Hash before committing, then check the live draft again. A network response
// or digest must never replace typing, a rename or a newer sync receipt.
async function pullArticle(path, cfg, opts) {
  const started = Date.now();
  const source = vaultSource(cfg);
  const before = findArticle(path, cfg);
  const previous = before?.vault?.sha;
  const reviewedText = opts.resolve && before ? buildFile(before) : null;
  const got = cfg.mode === "cloud"
    ? await hubPullFile(cfg.cloudUrl, path, !syncConfigured(cfg))
    : await ghVaultPullFile(cfg.ghRepo, cfg.ghBranch, path);
  if (!got.sha || typeof got.content !== "string") throw new Error("缺少远端版本或正文");
  const next = fromVaultRemote(got.content, path, got.sha, cfg.mode);
  next.vault.localSha = await gitBlobSha1(buildFile(next));
  const draft = findArticle(path, cfg);
  const text = draft ? buildFile(draft) : "";
  const localSha = draft ? await gitBlobSha1(text) : "";
  const live = findArticle(path, cfg);
  if (vaultSource({ ...syncCfg, mode: cfg.mode }) !== source ||
      (opts.batch && cfg.mode !== syncCfg.mode) || (opts.id && live?.id !== opts.id) ||
      (before && before.id !== live?.id) || previous !== live?.vault?.sha ||
      draft?.id !== live?.id || (live && buildFile(live) !== text) || syncRT.busy) {
    return { ok: false, reason: "changed" };
  }
  const v = live?.vault;
  const samePath = !live || vaultPathOf(live, cfg) === path;
  const equal = samePath && (localSha === got.sha || localSha === next.vault.localSha);
  const clean = v && samePath && !v.conflict && localSha === (v.localSha || v.sha);
  const resolve = opts.resolve && reviewedText === text && live?.id === opts.resolve.id &&
    got.sha === opts.resolve.remoteSha && v?.conflict?.remoteSha === got.sha;
  if (live && !equal && !resolve && !v?.conflict && v?.sha === got.sha) {
    return { ok: true, draft: live, unchanged: true, dirty: !clean };
  }
  if (live && !equal && !clean && !resolve) {
    const cf = { path, remoteSha: got.sha, remoteContent: got.content, localSha };
    persistVaultMetaQuiet(live.id, d => {
      d.vault = { ...(v || next.vault), sha: v?.sha || "", source, conflict: cf };
    });
    syncDropDraft(live.id);
    refreshConflict();
    renderSyncControls();
    return { ok: false, reason: "conflict", id: live.id };
  }
  if (live) {
    if (resolve && !equal) archiveLocalCopy(live, path);
    for (const key of ["id", "created", "sortRank", "blogPublish", "caret", "pub", "src"]) next[key] = live[key];
    if (equal) next.updated = live.updated;
  }
  const result = equal ? { ...live, vault: next.vault, syncDirty: false } : next;
  if (equal) result.vault.localSha = localSha;
  store.set("d." + result.id, result);
  if (state.cur?.id === result.id) {
    clearTimeout(state.saveTimer);
    state.dirty = false;
    _regHooks.openDraft(result, true);
  }
  syncDropDraft(result.id);
  refreshConflict();
  syncRT.lastOkAt = Date.now();
  syncRT.lastReceipt = "↓ " + path + " (" + shortSha(got.sha) + ")";
  if (!equal) {
    const df = formatDiffText(text, got.content);
    recordSyncHistory({
      dir: "down", op: live ? "update" : "create", path, prevSha: localSha, newSha: got.sha,
      added: df.added, removed: df.removed, diffText: df.diffText,
      durationMs: Date.now() - started, source: opts.batch ? "pull" : "open",
    });
  }
  return { ok: true, draft: result, unchanged: equal, updated: !!live && !equal, created: !live };
}

export async function loadVaultPath(rawPath, modeOverride, opts = {}) {
  const path = normVaultPath(rawPath);
  if (!path) return { ok: false, reason: "invalid" };
  if (!saveNow()) return { ok: false, reason: "storage" };
  const mode = modeOverride || (syncCfg.mode === "off" ? (resolveCloudBase(syncCfg.cloudUrl) ? "cloud" : "github") : syncCfg.mode);
  try {
    const { draft, ...result } = await pullArticle(path, { ...syncCfg, mode }, opts);
    if (!result.ok) {
      if (result.reason === "conflict") {
        _regHooks.showSheet("connectors");
        renderSyncConflictMsg(syncRT.conflict);
      }
      toast(result.reason === "conflict" ? "两边都有改动，请核对差异" : "同步期间稿件有变化，请重试");
      return result;
    }
    if (state.cur?.id !== draft.id) {
      if (!saveNow()) return { ok: false, reason: "storage" };
      _regHooks.openDraft(draft, true);
    }
    _regHooks.setView("write");
    _regHooks.hideSheet(false);
    renderSyncControls();
    toast(result.dirty ? "已保留本机改动" : "已打开「" + path + "」");
    return { ...result, id: draft.id, path };
  } catch (e) {
    toast("载入失败：" + (e && e.message || e));
    return { ok: false, reason: "error", status: e && e.status };
  }
}

export async function syncPullFromRemote(opts) {
  opts = opts || {};
  const cfg = Object.assign({}, syncCfg);
  if (!syncConfigured(cfg)) {
    renderSyncMsg("bad", "请先启用并配置同步连接器。");
    return { ok: false, reason: "unconfigured" };
  }
  const started = Date.now();
  debugLog("PULL", "syncPullFromRemote start", { mode: cfg.mode, force: !!opts.force });
  try {
    let mdItems = [];
    let head = "";
    if (cfg.mode === "cloud") {
      const tr = await hubPullTree(cfg.cloudUrl);
      syncRT.remoteAssets = tr.assetMap;
      mdItems = tr.mdItems || [];
      head = tr.head || "";
    } else {
      mdItems = await ghVaultPullTree(cfg.ghRepo, cfg.ghBranch, cfg.ghDir);
    }
    const remoteByPath = {};
    mdItems.forEach(function (it) {
      const np = normVaultPath(it.path) || it.path;
      remoteByPath[np] = it;
    });
    syncRT.connInfo.ok = true;
    syncRT.connInfo.url = cfg.mode === "cloud" ? (cfg.cloudUrl || "/") : cfg.ghRepo;
    if (head) syncRT.connInfo.head = head;
    syncRT.connInfo.lastPingAt = Date.now();
    syncRT.connInfo.pingMs = Date.now() - started;

    const updated = [];
    const skippedDirty = [];
    const missingRemote = [];
    let unchanged = 0;

    const seen = new Set();
    for (const d of allLiveDrafts()) {
      if (d.backupOf || isBlank(d) || (d.vault && !sameVault(d.vault, cfg))) continue;
      const path = d.vault?.path || vaultPathOf(d, cfg);
      if (seen.has(path)) continue;
      seen.add(path);
      const rem = remoteByPath[path];
      if (!rem) {
        if (d.vault) missingRemote.push(path);
        continue;
      }
      if (rem.sha && rem.sha === d.vault?.sha && !d.vault.conflict) {
        if (syncQueue[d.id] || d.syncDirty) skippedDirty.push(path);
        else unchanged++;
        continue;
      }
      const result = await pullArticle(path, cfg, { batch: true, id: d.id });
      if (result.updated) updated.push(path);
      else if (result.unchanged) unchanged++;
      else skippedDirty.push(path);
    }

    saveSyncQueue();
    syncRT.lastErr = "";
    syncRT.lastOkAt = Date.now();
    const totalMs = Date.now() - started;
    syncRT.lastReceipt = "↓ 拉取更新 " + updated.length + " 篇 · " + totalMs + "ms";
    renderConnectorsSheet();
    const summaryParts = [
      "已从远端核对完成（" + totalMs + "ms）：更新 <b>" + updated.length + "</b> 篇，已是最新 " + unchanged + " 篇",
    ];
    if (skippedDirty.length) summaryParts.push("跳过本地未传 " + skippedDirty.length + " 篇（<code>" + esc(skippedDirty.join("、")) + "</code>）");
    if (missingRemote.length) summaryParts.push("远端已不存在 " + missingRemote.length + " 篇（<code>" + esc(missingRemote.join("、")) + "</code>，本机已保留）");
    renderSyncMsg("ok", summaryParts.join("；") + "。");
    toast("已更新 " + updated.length + " 篇，保留本机改动 " + skippedDirty.length + " 篇");
    return { ok: true, updated: updated, unchanged: unchanged, skippedDirty: skippedDirty, missingRemote: missingRemote, durationMs: totalMs };
  } catch (e) {
    syncRT.lastErr = "拉取远端失败：" + ((e && e.message) || e);
    debugLog("ERR", "syncPullFromRemote failed", { status: e && e.status });
    renderConnectorsSheet();
    renderSyncMsg("bad", esc(syncRT.lastErr));
    return { ok: false, reason: "error", message: syncRT.lastErr };
  }
}

function renderRemoteVaultList() {
  const box = $("#rm-vault-list");
  if (!box) return;
  const q = (($("#rm-vault-q") && $("#rm-vault-q").value) || "").trim().toLowerCase();
  const list = _rmVaultItems.filter(function (it) {
    return !q || (it.title + "\n" + it.path).toLowerCase().indexOf(q) >= 0;
  });
  box.innerHTML = list.length
    ? list.map(function (it) {
      return '<button class="sync-ritem" type="button" data-sync-open="' + esc(it.path) + '">' +
        '<span class="t">' + esc(it.title) + "</span><small>" + esc(it.path) + "</small></button>";
    }).join("")
    : '<p class="hint">' + (_rmVaultItems.length ? "没有匹配「" + esc(q) + "」的笔记。" : "远端笔记库还是空的。") + "</p>";
}

function setRemoteVaultMsg(kind, html) {
  const box = $("#rm-vault-msg");
  if (box) box.innerHTML = html ? '<p class="note' + (kind === "ok" ? " ok" : kind === "bad" ? " bad" : "") + '">' + html + "</p>" : "";
}

export async function syncPullList(sourceMode) {
  const mode = sourceMode || (syncCfg.mode === "github" ? "github" : "cloud");
  const isRemoteOpen = $("#sheet-remote") && $("#sheet-remote").classList.contains("is-open");
  if (mode === "cloud" && !hubConfigured(syncCfg)) {
    const err = "请先在「连接器」启用并配置 Pinotes Cloud Hub。";
    if (isRemoteOpen) setRemoteVaultMsg("bad", err);
    else renderSyncMsg("bad", err);
    if ($("#rm-vault-list")) $("#rm-vault-list").innerHTML = "";
    return [];
  }
  if (mode === "github" && !ghVaultConfigured(syncCfg)) {
    const err = "请先在「连接器」启用并配置 GitHub Vault 与 PAT。";
    if (isRemoteOpen) setRemoteVaultMsg("bad", err);
    else renderSyncMsg("bad", err);
    if ($("#rm-vault-list")) $("#rm-vault-list").innerHTML = "";
    return [];
  }
  const vList = $("#rm-vault-list");
  if (vList) vList.innerHTML = '<p class="hint">读取远端目录…</p>';
  setRemoteVaultMsg("", "");
  try {
    let items = [];
    if (mode === "cloud") {
      const tr = await hubPullTree(syncCfg.cloudUrl);
      syncRT.remoteAssets = tr.assetMap;
      items = tr.mdItems;
    } else {
      items = await ghVaultPullTree(syncCfg.ghRepo, syncCfg.ghBranch, syncCfg.ghDir);
    }
    items.sort(function (a, b) { return a.path.localeCompare(b.path); });
    _rmVaultItems = items;
    renderRemoteVaultList();
    setRemoteVaultMsg("", "");
    return items;
  } catch (e) {
    _rmVaultItems = [];
    if (vList) vList.innerHTML = "";
    const msg = "拉取失败：" + esc((e && e.message) || e);
    if (isRemoteOpen) setRemoteVaultMsg("bad", msg);
    else renderSyncMsg("bad", msg);
    return [];
  }
}

export function setRemoteSource(src) {
  if (src !== "hub" && src !== "gh-vault" && src !== "gh-pr") src = "gh-pr";
  _rmSource = src;
  $$("#rm-source button[data-src]").forEach(function (b) {
    b.setAttribute("aria-pressed", String(b.dataset.src === src));
  });
  const vaultBox = $("#rm-vault-box");
  const blogBox = $("#rm-blog-box");
  if (vaultBox) vaultBox.hidden = src === "gh-pr";
  if (blogBox) blogBox.hidden = src !== "gh-pr";
  const hdr = $("#rm-hdr-src");
  if (hdr) {
    hdr.textContent = src === "hub" ? "Pinotes Hub" : src === "gh-vault" ? "GitHub Vault" : repoSlugOf(GH) + "@" + GH.base;
  }
  if (src === "gh-pr") {
    $("#rm-out").innerHTML = "";
    if (pk.hold) pkIdle();
    else pkStart();
  } else {
    syncPullList(src === "hub" ? "cloud" : "github");
  }
}

export function prepareRemoteSheet(preferredSrc) {
  if (preferredSrc) _rmSource = preferredSrc;
  else if (pk.hold) _rmSource = "gh-pr";
  setRemoteSource(_rmSource);
}

export function initConnectors() {
  syncCfg = loadSyncCfg();
  syncQueue = store.get("syncQueue") || {};
  recoverDuplicatePaths();
  refreshConflict();
  setGhTarget(syncCfg.pubRepo, syncCfg.pubBase);
  renderSyncControls();
}

export function bindConnectors() {
  /* PAT pool */
  $("#btn-tok-save").addEventListener("click", async function () {
    const v = $("#tok-in").value.trim();
    const old = tok.get();
    if (!v && !old) { tokMsg("bad", "先把令牌粘贴到输入框。"); return; }
    if (v && (/\s/.test(v) || v.length < 20)) { tokMsg("bad", "这看起来不是完整的令牌，请重新复制。"); return; }
    try { tok.set(v || old, $("#tok-remember").checked); } catch (e) { tokMsg("bad", "浏览器禁止本地存储，无法保存令牌。"); return; }
    tokState.bad = "";
    tokState.ok = false;
    clearPkTree();
    invalidateBaselineCache();
    renderConnectorsSheet();
    renderPublish();
    tokMsg("", "验证中…");
    const fine = /^github_pat_/.test(v || old);
    const verifyRepo = isPubEnabled() ? repoSlugOf(GH) : (syncCfg.ghRepo || repoSlugOf(GH));
    try {
      const repo = await ghReq("GET", "/repos/" + verifyRepo);
      if (repo && repo.permissions && repo.permissions.push === false) {
        const np = new GhError(403, "no push");
        np.code = "nopush";
        throw np;
      }
      tokState.ok = true;
      tokMsg(
        "ok",
        "已验证：" + esc(verifyRepo) +
        (fine ? "" : "<br>建议使用只授权目标仓库的 fine-grained token。")
      );
    } catch (e) {
      if (e.status === 0) tokMsg("", "已保存，离线时将在操作中验证。");
      else if (isTokenProblem(e)) { tokState.bad = ghMsg(e, verifyRepo); tokMsg("bad", esc(tokState.bad)); }
      else tokMsg("bad", "验证失败：" + esc(ghMsg(e, verifyRepo)));
    }
    renderConnectorsSheet();
    renderPublish();
    if (tokState.ok && remote.pending) loadRemote(remote.path, { picked: remote.picked });
    else if (tokState.ok && pk.pending) _regHooks.showSheet("remote");
  });

  $("#btn-tok-clear").addEventListener("click", function () {
    tok.clear();
    tokState.bad = "";
    tokState.ok = false;
    clearPkTree();
    invalidateBaselineCache();
    renderConnectorsSheet();
    renderPublish();
    tokMsg("ok", "已从本设备清除令牌。");
  });

  $("#tok-in").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); $("#btn-tok-save").click(); }
  });

  /* Mutually exclusive Vault channel toggles + Blog PR toggle */
  $("#conn-hub-on").addEventListener("change", function () {
    if (this.checked) {
      $("#conn-ghv-on").checked = false;
      syncCfg.mode = "cloud";
    } else {
      syncCfg.mode = $("#conn-ghv-on").checked ? "github" : "off";
    }
    saveSyncCfg();
    renderConnectorsSheet();
  });

  $("#conn-ghv-on").addEventListener("change", function () {
    if (this.checked) {
      $("#conn-hub-on").checked = false;
      syncCfg.mode = "github";
    } else {
      syncCfg.mode = $("#conn-hub-on").checked ? "cloud" : "off";
    }
    saveSyncCfg();
    renderConnectorsSheet();
  });

  $("#conn-ghpr-on").addEventListener("change", function () {
    syncCfg.pubEnabled = this.checked;
    saveSyncCfg();
    renderConnectorsSheet();
    renderPublish();
  });

  $("#sync-auto").addEventListener("change", function () {
    syncCfg.auto = this.checked;
    saveSyncCfg();
    renderSyncControls();
  });

  /* Save & test Pinotes Hub */
  $("#btn-sync-save").addEventListener("click", async function () {
    readConnectorsInputs();
    renderConnectorsSheet();
    if (syncCfg.mode === "off") { syncRT.lastErr = ""; syncRT.conflict = null; renderSyncMsg("ok", "已关闭 Vault 同步。"); return; }
    if (syncCfg.mode === "github") {
      $("#btn-ghv-save").click();
      return;
    }
    if (!resolveCloudBase(syncCfg.cloudUrl) || !cloudTok.get()) {
      renderSyncMsg("bad", "请填写 Hub 地址与 Sync Token。");
      return;
    }
    const t0 = Date.now();
    try {
      const ping = await hubPing(syncCfg.cloudUrl);
      const pingMs = Date.now() - t0;
      syncRT.lastErr = "";
      syncRT.lastOkAt = Date.now();
      syncRT.connInfo = {
        ok: true,
        url: syncCfg.cloudUrl || "/",
        head: (ping && ping.head) || "",
        rebuilding: !!(ping && ping.rebuilding),
        lastBuildAt: (ping && ping.last_build_at) || 0,
        lastPingAt: Date.now(),
        pingMs: pingMs,
      };
      debugLog("PING", "connected (" + pingMs + "ms)", {
        head: shortSha(ping && ping.head),
        rebuilding: !!(ping && ping.rebuilding),
        historyCount: (ping && ping.history_count) || 0,
      });
      renderConnectorsSheet();
      renderSyncMsg(
        "ok",
        "已连接（HEAD <code>" + esc((ping && ping.head) || "-") + "</code> · " + pingMs + "ms" +
        (ping && ping.history_count ? " · 远端记录 " + ping.history_count + " 条" : "") + "）。"
      );
      syncFlush({ force: true, source: "save" });
    } catch (e) {
      syncRT.connInfo.ok = false;
      syncRT.lastErr = (e && e.message) || "连接失败";
      debugLog("ERR", "ping failed", { status: e && e.status });
      renderConnectorsSheet();
      renderSyncMsg("bad", "连接失败：" + esc(syncRT.lastErr));
    }
  });

  /* Save & test GitHub Direct Vault */
  $("#btn-ghv-save").addEventListener("click", async function () {
    $("#conn-ghv-on").checked = true;
    $("#conn-hub-on").checked = false;
    readConnectorsInputs();
    renderConnectorsSheet();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(syncCfg.ghRepo)) {
      renderSyncMsg("bad", "请填写 owner/repo 格式仓库。");
      return;
    }
    if (!tok.get() || tokState.bad) {
      renderSyncMsg("bad", "请先在上方配置可用 GitHub PAT。");
      return;
    }
    const t0 = Date.now();
    try {
      const meta = await ghVaultPing(syncCfg.ghRepo);
      const pingMs = Date.now() - t0;
      syncRT.lastErr = "";
      syncRT.lastOkAt = Date.now();
      syncRT.connInfo = {
        ok: true,
        url: syncCfg.ghRepo + "@" + (syncCfg.ghBranch || "main"),
        head: "",
        rebuilding: false,
        lastBuildAt: 0,
        lastPingAt: Date.now(),
        pingMs: pingMs,
      };
      renderConnectorsSheet();
      renderSyncMsg("ok", "已连接：<code>" + esc((meta && meta.full_name) || syncCfg.ghRepo) + "</code>（" + pingMs + "ms）。");
      syncFlush({ force: true, source: "save" });
    } catch (e) {
      syncRT.connInfo.ok = false;
      syncRT.lastErr = ghMsg(e, syncCfg.ghRepo);
      renderConnectorsSheet();
      renderSyncMsg("bad", "验证失败：" + esc(syncRT.lastErr));
    }
  });

  /* Save Blog PR target */
  $("#btn-ghpr-save").addEventListener("click", function () {
    readConnectorsInputs();
    clearPkTree();
    invalidateBaselineCache();
    renderConnectorsSheet();
    renderPublish();
    renderSyncMsg("ok", "已保存目标：<code>" + esc(repoSlugOf(GH) + "@" + GH.base) + "</code>。");
  });

  const pullNowBtn = $("#btn-sync-pull-now");
  if (pullNowBtn) {
    pullNowBtn.addEventListener("click", function () {
      readConnectorsInputs();
      saveNow();
      syncPullFromRemote();
    });
  }

  $("#btn-sync-pull").addEventListener("click", function () {
    readConnectorsInputs();
    _rmSource = syncCfg.mode === "github" ? "gh-vault" : "hub";
    _regHooks.showSheet("remote");
  });

  $("#btn-sync-flush").addEventListener("click", function () {
    saveNow();
    debugLog("TRIG", "manual flush button clicked");
    syncEnqueue(state.cur, { immediate: true });
  });

  $("#btn-sync-now").addEventListener("click", function () {
    saveNow();
    debugLog("TRIG", "manual sync-now button clicked");
    syncEnqueue(state.cur, { immediate: true });
    if (state.cur?.vault?.conflict) _regHooks.showSheet("connectors");
    else if (syncQueue[state.cur?.id]) toast("正在同步 " + vaultPathOf(state.cur));
  });

  $("#btn-sync-clear").addEventListener("click", function () {
    cloudTok.clear();
    syncCfg = Object.assign({}, SYNC_CFG_DEFAULT, {
      pubEnabled: syncCfg.pubEnabled,
      pubRepo: syncCfg.pubRepo,
      pubBase: syncCfg.pubBase,
    });
    saveSyncCfg();
    syncQueue = {};
    saveSyncQueue();
    syncRT.lastErr = "";
    syncRT.lastReceipt = "";
    syncRT.conflict = null;
    syncRT.remoteAssets = null;
    syncRT.connInfo = { ok: false, url: "", head: "", rebuilding: false, lastBuildAt: 0, lastPingAt: 0, pingMs: 0 };
    _rmVaultItems = [];
    if ($("#rm-vault-list")) $("#rm-vault-list").innerHTML = "";
    renderConnectorsSheet();
    renderSyncMsg("ok", "已清除这台设备上的 Vault 同步配置与 Sync Token。");
  });

  /* Update History tabs, pagination & DEBUG toggle */
  const shTab = $("#sh-tab");
  if (shTab) {
    shTab.addEventListener("click", function (e) {
      const b = e.target.closest("button[data-sh-tab]");
      if (!b) return;
      syncRT.historyTab = b.dataset.shTab;
      syncRT.historyPage = 1;
      renderSyncHistory();
      if (syncRT.historyTab === "remote" && !syncRT.remoteHistory.length && hubConfigured(syncCfg)) {
        loadRemoteHistory(50);
      }
    });
  }
  const shList = $("#sync-history-list");
  if (shList) {
    shList.addEventListener("click", function (e) {
      const b = e.target.closest("button[data-sh-page]");
      if (!b || b.disabled) return;
      const cur = syncRT.historyPage || 1;
      syncRT.historyPage = b.dataset.shPage === "next" ? cur + 1 : Math.max(1, cur - 1);
      renderSyncHistory();
    });
  }
  const shRef = $("#btn-sh-refresh");
  if (shRef) {
    shRef.addEventListener("click", function () {
      syncRT.historyPage = 1;
      if (syncRT.historyTab === "remote") loadRemoteHistory(50);
      else renderSyncHistory();
    });
  }
  const shClr = $("#btn-sh-clear");
  if (shClr) {
    shClr.addEventListener("click", function () {
      syncRT.historyPage = 1;
      clearSyncHistory();
      renderSyncHistory();
      toast("已清空本机同步历史");
    });
  }
  const dbgSw = $("#sync-debug");
  if (dbgSw) {
    dbgSw.addEventListener("change", function () {
      setDebugEnabled(this.checked);
      renderSyncDebug();
    });
  }
  const dbgCopy = $("#btn-debug-copy");
  if (dbgCopy) {
    dbgCopy.addEventListener("click", function () {
      const text = formatDebugText();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { toast("已复制 DEBUG 日志"); }, function () { toast("复制失败"); });
      } else {
        toast("当前环境不支持剪贴板复制");
      }
    });
  }
  const dbgClear = $("#btn-debug-clear");
  if (dbgClear) {
    dbgClear.addEventListener("click", function () {
      clearDebugLines();
      renderSyncDebug();
      toast("已清空 DEBUG 日志");
    });
  }

  subscribeSyncLog(function () {
    const connSheet = $("#sheet-connectors");
    if (connSheet && connSheet.classList.contains("is-open")) {
      renderSyncStatusCard();
      if (syncRT.historyTab === "local") renderSyncHistory();
      renderSyncDebug();
    }
  });

  /* Deliver sheet blog staging switch */
  $("#deliver-cur-stage").addEventListener("change", function () {
    if (!state.cur) return;
    setDraftBlogPublish(state.cur, this.checked);
    renderExportConnectors();
    renderMoreSummary();
  });

  /* Unified Remote Source Switcher */
  $("#rm-source").addEventListener("click", function (e) {
    const b = e.target.closest("button[data-src]");
    if (b) setRemoteSource(b.dataset.src);
  });
  $("#btn-rm-vault-re").addEventListener("click", function () {
    syncPullList(_rmSource === "hub" ? "cloud" : "github");
  });
  $("#rm-vault-q").addEventListener("input", renderRemoteVaultList);
  $("#rm-vault-list").addEventListener("click", function (e) {
    const b = e.target.closest("[data-sync-open]");
    if (b) loadVaultPath(b.dataset.syncOpen, _rmSource === "hub" ? "cloud" : "github");
  });

  $("#sync-conflict").addEventListener("click", async function (e) {
    const cf = syncRT.conflict;
    if (!cf || syncRT.busy || !e.target.closest("button") || !saveNow()) return;
    const d = liveDraft(cf.id);
    if (!d || d.vault?.conflict?.remoteSha !== cf.remoteSha || !sameVault(d.vault, syncCfg)) return;
    if (e.target.id === "btn-sync-use-remote") {
      await loadVaultPath(cf.path, d.vault.mode, { resolve: cf });
    } else if (e.target.id === "btn-sync-force-push") {
      if (!cf.remoteSha || vaultPathOf(d) !== cf.path) return toast("请重新打开远端文件核对路径和版本");
      if (confirm("确认用本机稿件覆盖远端 " + cf.path + "？")) {
        syncEnqueue(d, { immediate: true, forceOverwrite: true });
      }
    }
  });

  window.addEventListener("online", function () {
    debugLog("NET", "online event fired", { ready: readyQueueKeys().length });
    if (readyQueueKeys().length) syncFlush({ resetBackoff: true, source: "online" });
  });
  document.addEventListener("visibilitychange", function () {
    if (document.hidden || navigator.onLine === false) return;
    const due = readyQueueKeys().some(function (k) {
      const ent = syncQueue[k];
      return ent && !ent.exhausted && (!ent.nextAt || ent.nextAt <= Date.now());
    });
    if (due) syncFlush({ source: "resume" });
  });
}

export function buildSyncApi() {
  return {
    config: function (next, tokenVal, remember) {
      if (next) {
        syncCfg = Object.assign({}, SYNC_CFG_DEFAULT, syncCfg, next);
        saveSyncCfg();
        if (typeof tokenVal === "string") cloudTok.set(tokenVal, remember !== false);
        renderSyncControls();
      }
      return Object.assign({}, syncCfg);
    },
    status: function () {
      return {
        mode: syncCfg.mode,
        configured: syncConfigured(),
        pubEnabled: isPubEnabled(),
        pubTarget: repoSlugOf(GH) + "@" + GH.base,
        busy: syncRT.busy,
        queueCount: queueKeys().length,
        readyCount: readyQueueKeys().length,
        queuedIds: queueKeys(),
        lastOkAt: syncRT.lastOkAt,
        lastErr: syncRT.lastErr,
        lastReceipt: syncRT.lastReceipt,
        connInfo: Object.assign({}, syncRT.connInfo),
        conflict: syncRT.conflict,
      };
    },
    commit: function (d, opts) {
      saveNow();
      return syncCommitDraft(d || state.cur, opts);
    },
    now: function (opts) {
      saveNow();
      if (!syncEnqueue(state.cur, { immediate: true, forceOverwrite: !!(opts && opts.forceOverwrite) })) {
        return Promise.resolve({ ok: false, reason: state.cur?.vault?.conflict ? "conflict" : "skipped" });
      }
      return syncRT.flushPromise || Promise.resolve({ ok: true });
    },
    flush: syncFlush,
    pull: function (srcMode) { return syncPullList(srcMode); },
    pullUpdates: syncPullFromRemote,
    open: loadVaultPath,
    history: getSyncHistory,
    remoteHistory: loadRemoteHistory,
    clearHistory: clearSyncHistory,
    debug: function (on) {
      if (typeof on === "boolean") { setDebugEnabled(on); renderSyncDebug(); }
      return isDebugEnabled();
    },
    debugLog: getDebugLines,
    pathOf: vaultPathOf,
    blobSha: gitBlobSha1,
    effectiveView: function (d) { return effectiveView(d || state.cur); },
  };
}
