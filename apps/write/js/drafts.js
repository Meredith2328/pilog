import { SORTS } from "./constants.js";
import { $, $$, esc, relTime, toast } from "./utils.js";
import { catOf, cleanCat, cleanSlug, pathOf, buildFile, parseFile, blankDraft } from "./frontmatter.js";
import { firstHeading, proseCount } from "./markdown.js";
import {
  store, state, isBlank, loadDraft, allDrafts, allLiveDrafts, archiveLocalCopy, writeIndex, persistDraft, removeDraft, saveNow, setSave,
} from "./store.js";

let _suppressClick = false;
let _drag = null;
let _menuOpen = false;
let _searchQ = "";
let _searchFull = false;

let _dfHooks = {
  fillFields: function () {},
  hideSheet: function () {},
  setView: function () {},
  openImages: function () {},
  renderMoreSummary: function () {},
  syncThemeBtn: function () {},
  syncStageUi: function () {},
  onDraftChanged: function () {},
  onBatchDone: function () {},
  onActiveUpdated: function () {},
  onDraftLeave: function () {},
};

export function registerDraftHooks(hooks) {
  Object.assign(_dfHooks, hooks || {});
}

const pinyin = (function () {
  function mk(loc) {
    try { return new Intl.Collator(loc, { sensitivity: "base", numeric: true, usage: "sort" }); }
    catch (e) { return null; }
  }
  const c = mk("zh-Hans-CN-u-co-pinyin") || mk("zh-Hans-CN") || mk("zh");
  return c && c.compare("阿", "波") < 0 ? c : null;
})();

export function draftTitle(d) {
  return d.title.trim() || firstHeading(d.body);
}

function pinyinCompare(a, b) {
  return pinyin ? pinyin.compare(a, b) : 0;
}

function cmpTitle(a, b) {
  const ta = draftTitle(a);
  const tb = draftTitle(b);
  if (!ta || !tb) return ta ? -1 : tb ? 1 : 0;
  const r = pinyinCompare(ta, tb);
  return r || (ta === tb ? 0 : ta < tb ? -1 : 1);
}

function cmpUpdated(a, b) { return (b.updated || 0) - (a.updated || 0); }
function cmpCreated(a, b) { return (b.created || 0) - (a.created || 0); }
function rankOf(d) { return d.sortRank == null || !isFinite(d.sortRank) ? -(d.created || 0) : d.sortRank; }
function cmpManual(a, b) { return rankOf(a) - rankOf(b) || cmpUpdated(a, b); }

function sortCmp() {
  return state.prefs.sort === "created" ? cmpCreated
    : state.prefs.sort === "title" ? cmpTitle
    : state.prefs.sort === "manual" ? cmpManual
    : cmpUpdated;
}

function isSticky(d) {
  return !!(d.pinned || d.pin) && !d.archived;
}

function draftMatches(d, q) {
  if (!q) return true;
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = _searchFull
    ? (draftTitle(d) + "\n" + d.body + "\n" + (d.tags || []).join(" ") + "\n" + catOf(d)).toLowerCase()
    : draftTitle(d).toLowerCase();
  return terms.every(function (t) { return hay.indexOf(t) >= 0; });
}

function plainPara(p) {
  return p.replace(/^ {0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^ {0,3}```.*$/gm, "").replace(/\s+/g, " ").trim();
}

function hlTerms(text, terms) {
  const re = new RegExp(terms.map(function (t) { return t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }).join("|"), "gi");
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    out += esc(text.slice(last, m.index)) + "<mark>" + esc(m[0]) + "</mark>";
    last = m.index + m[0].length;
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out + esc(text.slice(last));
}

function draftSnippet(d, q) {
  if (!_searchFull || !q) return "";
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return "";
  const paras = d.body.replace(/\r\n?/g, "\n").split(/\n{2,}/).map(plainPara).filter(Boolean);
  let best = "";
  let bestScore = 0;
  for (let i = 0; i < paras.length; i++) {
    const low = paras[i].toLowerCase();
    let score = 0;
    for (let k = 0; k < terms.length; k++) if (low.indexOf(terms[k]) >= 0) score++;
    if (score > bestScore) { best = paras[i]; bestScore = score; }
  }
  if (!best) return "";
  const lowBest = best.toLowerCase();
  let at = -1;
  terms.forEach(function (t) {
    const p = lowBest.indexOf(t);
    if (p >= 0 && (at < 0 || p < at)) at = p;
  });
  if (at < 0) at = 0;
  const start = Math.max(0, at - 36);
  const end = Math.min(best.length, at + 120);
  let text = best.slice(start, end).trim();
  if (start > 0) text = "…" + text;
  if (end < best.length) text += "…";
  return '<span class="drow-snip">' + hlTerms(text, terms) + "</span>";
}

export function visibleDrafts() {
  const list = allDrafts().filter(function (d) {
    if (state.prefs.filter === "archived") { if (!d.archived) return false; }
    else if (d.archived) return false;
    return draftMatches(d, _searchQ);
  });
  const cmp = sortCmp();
  return list.sort(function (a, b) {
    if (state.prefs.filter !== "archived" && isSticky(a) !== isSticky(b)) return isSticky(a) ? -1 : 1;
    return cmp(a, b);
  });
}

export function setMenu(open) {
  const pop = $("#d-menu-pop");
  const btn = $("#d-menu");
  if (!pop || !btn) return;
  pop.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
  _menuOpen = !!open;
}

export function resetSearch() {
  _searchQ = "";
  _searchFull = false;
  const q = $("#d-search");
  const full = $("#d-search-full");
  const clear = $("#d-search-clear");
  if (q) { q.value = ""; q.placeholder = "搜索标题"; }
  if (full) full.setAttribute("aria-pressed", "false");
  if (clear) clear.hidden = true;
}

function syncDraftTools() {
  if (SORTS.indexOf(state.prefs.sort) < 0) state.prefs.sort = "updated";
  if (state.prefs.filter !== "archived") state.prefs.filter = "all";
  $("#d-sort").value = state.prefs.sort;
  const title = $("#sh-drafts-t");
  if (title) title.textContent = state.prefs.filter === "archived" ? "归档" : "稿件";
  const menu = $("#d-menu");
  const back = $("#d-back");
  const isArch = state.prefs.filter === "archived";
  if (menu) menu.hidden = isArch;
  if (back) back.hidden = !isArch;
  if (isArch) setMenu(false);
}

function draftBadges(d, active, queued) {
  return (active ? '<span class="badge ink">编辑中</span>' : "") +
    (d.blogPublish ? '<span class="badge hl">待发布</span>' : "") +
    (d.src ? '<span class="badge">线上</span>' : "") +
    (d.backupOf ? '<span class="badge hl">本机副本</span>' :
      d.vault && d.vault.conflict ? '<span class="badge hl">待解决</span>' :
      queued || d.syncDirty ? '<span class="badge">待同步</span>' :
      d.vault && d.vault.sha ? '<span class="badge">已同步</span>' : "") +
    (d.draft ? '<span class="badge">DRAFT</span>' : "") +
    (d.exported && d.exported >= d.updated ? '<span class="badge">已导出</span>' : "") +
    (d.pub && d.pub.number ? '<span class="badge">PR #' + esc(d.pub.number) + "</span>" : "");
}

function draftRow(d, showFile, queued) {
  const t = draftTitle(d);
  const active = !!state.cur && state.cur.id === d.id;
  const arch = state.prefs.filter === "archived";
  const isPinned = !!(d.pinned || d.pin);
  const btns = arch
    ? '<button class="drow-pin" type="button" data-act="restore" aria-label="恢复到全部稿件">恢复</button>' +
      '<button class="drow-arc is-danger" type="button" data-act="del" aria-label="删除">删除</button>'
    : '<button class="drow-pin' + (isPinned ? " is-on" : "") + '" type="button" data-act="pin" aria-label="' +
        (isPinned ? "取消置顶" : "置顶") + '">' + (isPinned ? "取消置顶" : "置顶") + "</button>" +
      '<button class="drow-arc" type="button" data-act="archive" aria-label="归档">归档</button>';
  return '<div class="drow' + (active ? " is-active" : "") + (isPinned && !arch ? " is-pinned" : "") +
    '" data-id="' + esc(d.id) + '">' +
    '<button class="drow-main" type="button" data-act="open">' +
    '<span class="drow-t' + (t ? "" : " is-empty") + '">' + esc(t || "无标题稿件") + "</span>" +
    '<span class="drow-m"><span>posts/' + esc(catOf(d)) + (showFile ? "/" + esc(pathOf(d).split("/").pop()) : "") + "</span><span>" + proseCount(d.body) + " 字</span><span>" +
    relTime(d.updated) + "</span>" + draftBadges(d, active, queued) + "</span>" + draftSnippet(d, _searchQ) + "</button>" + btns + "</div>";
}

export function renderDrafts() {
  syncDraftTools();
  const list = visibleDrafts();
  const all = allDrafts();
  const arch = all.filter(function (d) { return d.archived; }).length;
  const sticky = all.filter(function (d) { return isSticky(d); }).length;
  const clear = $("#d-search-clear");
  if (clear) clear.hidden = !_searchQ;
  $("#drafts-sub").textContent = _searchQ
    ? (list.length ? list.length + " 个结果" : "没有匹配")
    : state.prefs.filter === "archived"
      ? (list.length ? list.length + " 篇" : "没有归档")
      : (list.length ? list.length + " 篇" : "没有稿件") + (sticky ? " · 置顶 " + sticky : "") + (arch ? " · 归档 " + arch : "");
  if (!list.length) {
    const hint = _searchQ ? "没有找到匹配「" + esc(_searchQ) + "」的稿件。"
      : state.prefs.filter === "archived" ? "没有归档的稿件。点稿件行尾的「归档」就会出现在这里。"
      : "还没有稿件，点左上角「新建」开始写。";
    $("#draft-list").innerHTML = '<p class="note">' + hint + "</p>";
    return;
  }
  const queue = store.get("syncQueue") || {};
  const counts = new Map();
  for (const d of list) counts.set(draftTitle(d), (counts.get(draftTitle(d)) || 0) + 1);
  $("#draft-list").innerHTML = list.map(d => draftRow(d, counts.get(draftTitle(d)) > 1, queue[d.id])).join("");
  _dfHooks.renderMoreSummary();
}

export function openDraft(d, quiet) {
  if (state.cur && state.cur.id !== d.id) {
    const prev = state.cur;
    saveNow();
    if (isBlank(prev)) removeDraft(prev.id);
    else _dfHooks.onDraftLeave(prev);
  }
  state.cur = d;
  state.index.active = d.id;
  if (state.index.ids.indexOf(d.id) < 0) state.index.ids.push(d.id);
  try { writeIndex(); } catch (e) { /* surfaced on next save */ }
  _dfHooks.fillFields();
  const pubOut = $("#pub-out");
  if (pubOut) pubOut.innerHTML = "";
  const pubSteps = $("#pub-steps");
  if (pubSteps) pubSteps.hidden = true;
  if (state.body) {
    const c = Math.min(d.caret || 0, state.body.value.length);
    state.body.setSelectionRange(c, c);
    state.body.scrollTop = 0;
  }
  const dn = $("#draft-n");
  if (dn) dn.textContent = state.index.ids.length;
  setSave("ok", d.body || d.title ? "已恢复" : "新稿件", d.updated);
  _dfHooks.syncStageUi();
  if (!quiet) toast(d.title.trim() ? "打开「" + d.title.trim() + "」" : "打开无标题稿件");
}

export function newDraft() {
  if (state.cur && isBlank(state.cur)) {
    _dfHooks.hideSheet(false);
    _dfHooks.setView("write");
    toast("当前已是空白稿件");
    return;
  }
  const d = blankDraft();
  openDraft(d, true);
  state.dirty = true;
  saveNow();
  _dfHooks.hideSheet(false);
  _dfHooks.setView("write");
  toast("新稿件");
}

function normalizeManual() {
  const list = visibleDrafts();
  const seen = {};
  list.forEach(function (d) { seen[d.id] = 1; });
  const rest = allDrafts().filter(function (d) { return !seen[d.id]; }).sort(cmpManual);
  list.concat(rest).forEach(function (d, i) {
    if (d.sortRank === i) return;
    d.sortRank = i;
    persistDraft(d);
  });
}

function reorderDrafts(id, target) {
  const list = visibleDrafts().map(function (d) { return d.id; });
  const from = list.indexOf(id);
  if (from < 0) return;
  list.splice(from, 1);
  target = Math.max(0, Math.min(target, list.length));
  list.splice(target, 0, id);
  const seen = {};
  list.forEach(function (x, i) {
    const d = loadDraft(x);
    if (!d) return;
    seen[x] = 1;
    if (d.sortRank === i) return;
    d.sortRank = i;
    persistDraft(d);
  });
  allDrafts().filter(function (d) { return !seen[d.id]; }).sort(cmpManual)
    .forEach(function (d, i) { d.sortRank = list.length + i; persistDraft(d); });
  renderDrafts();
}

export function bindDrafts() {
  $("#draft-list").addEventListener("click", function (e) {
    if (_suppressClick) { _suppressClick = false; return; }
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const row = btn.closest(".drow");
    if (!row) return;
    const id = row.dataset.id;
    const act = btn.dataset.act;
    if (act === "open") {
      if (!state.cur || id !== state.cur.id) { const d = loadDraft(id); if (d) openDraft(d); }
      _dfHooks.hideSheet(false);
      _dfHooks.setView("write");
      return;
    }
    const target = state.cur && state.cur.id === id ? state.cur : loadDraft(id);
    if (!target) return;
    if (["pin", "archive", "restore"].includes(act)) {
      if (act === "pin") {
        target.pinned = target.pin = !isSticky(target);
      } else {
        target.archived = act === "archive";
        if (!target.archived) delete target.backupOf;
        toast(target.archived ? "已归档，右上角 ⋯ → 查看归档文章" : "已恢复到全部稿件");
      }
      target.syncDirty = !!target.vault;
      persistDraft(target);
      if (state.cur?.id === id) {
        if (act === "pin") _dfHooks.fillFields();
        _dfHooks.onActiveUpdated();
      }
      if (target.vault) _dfHooks.onDraftChanged(target);
      renderDrafts();
      return;
    }
    if (act !== "del") return;
    if (!btn.classList.contains("is-armed")) {
      btn.classList.add("is-armed");
      btn.textContent = "确认删除";
      setTimeout(function () { if (btn.isConnected) { btn.classList.remove("is-armed"); btn.textContent = "删除"; } }, 3000);
      return;
    }
    removeDraft(id);
    if (state.cur && state.cur.id === id) {
      const rest2 = allDrafts();
      state.cur = null;
      openDraft(rest2[0] || blankDraft(), true);
      if (!rest2.length) { state.dirty = true; saveNow(); }
    }
    $("#draft-n").textContent = state.index.ids.length;
    renderDrafts();
    toast("已删除");
  });

  $("#d-menu").addEventListener("click", function () { setMenu(!_menuOpen); });
  $("#d-images").addEventListener("click", function () { setMenu(false); _dfHooks.openImages(); });
  document.addEventListener("click", function (e) {
    if (_menuOpen && !(e.target.closest && e.target.closest(".dmenu"))) setMenu(false);
  });
  $("#d-menu-pop").addEventListener("click", function () { setMenu(false); });
  $("#d-archived").addEventListener("click", function () {
    state.prefs.filter = "archived";
    store.set("prefs", state.prefs);
    setMenu(false);
    resetSearch();
    renderDrafts();
  });
  $("#d-back").addEventListener("click", function () {
    state.prefs.filter = "all";
    store.set("prefs", state.prefs);
    resetSearch();
    renderDrafts();
  });

  (function bindSearch() {
    const input = $("#d-search");
    const clear = $("#d-search-clear");
    const full = $("#d-search-full");
    let timer = 0;
    if (!input || !clear) return;
    if (full) {
      full.addEventListener("click", function () {
        _searchFull = !_searchFull;
        full.setAttribute("aria-pressed", String(_searchFull));
        input.placeholder = _searchFull ? "搜索全文" : "搜索标题";
        renderDrafts();
        input.focus();
      });
    }
    input.addEventListener("input", function () {
      clear.hidden = !input.value;
      clearTimeout(timer);
      timer = setTimeout(function () { _searchQ = input.value.trim(); renderDrafts(); }, 140);
    });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        clearTimeout(timer);
        _searchQ = input.value.trim();
        renderDrafts();
        input.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        input.value = "";
        _searchQ = "";
        clear.hidden = true;
        renderDrafts();
      }
    });
    clear.addEventListener("click", function () {
      input.value = "";
      _searchQ = "";
      clear.hidden = true;
      renderDrafts();
      input.focus();
    });
  })();

  $("#d-sort").addEventListener("change", function () {
    const next = this.value;
    if (SORTS.indexOf(next) < 0 || next === state.prefs.sort) return;
    if (next === "manual") { normalizeManual(); toast("手动排序：长按稿件拖动调整顺序"); }
    state.prefs.sort = next;
    store.set("prefs", state.prefs);
    renderDrafts();
  });

  (function bindDrag() {
    const list = $("#draft-list");
    function canDrag() { return state.prefs.sort === "manual" && state.prefs.filter !== "archived"; }
    function targetIndex(y) {
      let idx = 0;
      for (let i = 0; i < _drag.rows.length; i++) {
        if (_drag.rows[i] === _drag.row) continue;
        const b = _drag.rows[i].getBoundingClientRect();
        if (y > b.top + b.height / 2) idx++;
      }
      return idx;
    }
    function start() {
      if (!_drag || !canDrag()) return;
      _drag.active = true;
      _drag.row.classList.add("is-dragging");
      list.classList.add("is-dragging");
      _drag.rows = $$(".drow", list);
      const visible = visibleDrafts();
      let pinned = 0;
      let isPin = false;
      const id = _drag.row.dataset.id;
      visible.forEach(function (d) {
        if (isSticky(d)) pinned++;
        if (d.id === id) isPin = isSticky(d);
      });
      _drag.group = isPin ? "pin" : "plain";
      _drag.min = isPin ? 0 : pinned;
      _drag.max = isPin ? Math.max(0, pinned - 1) : Math.max(_drag.min, _drag.rows.length - 1);
    }
    list.addEventListener("touchstart", function (e) {
      if (!canDrag() || e.touches.length !== 1) return;
      const row = e.target.closest(".drow");
      if (!row || e.target.closest(".drow-pin, .drow-arc")) return;
      const t = e.touches[0];
      _drag = { row: row, y0: t.clientY, timer: 0, active: false, moved: false, target: null };
      _drag.timer = setTimeout(start, 260);
    }, { passive: true });
    list.addEventListener("touchmove", function (e) {
      if (!_drag) return;
      const t = e.touches[0];
      const dy = t.clientY - _drag.y0;
      if (!_drag.active) {
        if (Math.abs(dy) > 8) { clearTimeout(_drag.timer); _drag = null; }
        return;
      }
      e.preventDefault();
      _drag.moved = true;
      _drag.row.style.transform = "translateY(" + dy + "px)";
      _drag.target = Math.max(_drag.min, Math.min(_drag.max, targetIndex(t.clientY)));
      const others = _drag.rows.filter(function (r) { return r !== _drag.row; });
      $$(".drow.is-target", list).forEach(function (r) { r.classList.remove("is-target"); });
      const mark = others[_drag.target] || others[others.length - 1];
      if (mark) mark.classList.add("is-target");
    }, { passive: false });
    function end(cancel) {
      if (!_drag) return;
      clearTimeout(_drag.timer);
      if (_drag.active) {
        _drag.row.style.transform = "";
        _drag.row.classList.remove("is-dragging");
        list.classList.remove("is-dragging");
        $$(".drow.is-target", list).forEach(function (r) { r.classList.remove("is-target"); });
        if (!cancel && _drag.moved && _drag.target != null) reorderDrafts(_drag.row.dataset.id, _drag.target);
        _suppressClick = true;
        setTimeout(function () { _suppressClick = false; }, 400);
      }
      _drag = null;
    }
    list.addEventListener("touchend", function () { end(false); });
    list.addEventListener("touchcancel", function () { end(true); });
  })();

  $("#btn-new").addEventListener("click", newDraft);
  $("#btn-import").addEventListener("click", function () {
    setMenu(false);
    $("#file-in").click();
  });
  $("#file-in").addEventListener("change", function () {
    const files = Array.prototype.slice.call(this.files || []);
    this.value = "";
    if (!files.length) return;
    importFileList(files, { fromDir: false });
  });

  function readDroppedEntry(entry, prefix, out) {
    if (!entry) return Promise.resolve();
    const name = entry.name || "";
    if (name.charAt(0) === ".") return Promise.resolve();
    const relPath = prefix ? (prefix + "/" + name) : name;
    if (entry.isFile) {
      if (!/\.(md|markdown)$/i.test(name)) return Promise.resolve();
      return new Promise(function (resolve) {
        entry.file(function (file) {
          file.text().then(function (text) {
            out.push({ name: file.name || name, relPath: relPath, text: text, mtime: file.lastModified || Date.now() });
            resolve();
          }, function () { resolve(); });
        }, function () { resolve(); });
      });
    }
    if (entry.isDirectory && typeof entry.createReader === "function") {
      const reader = entry.createReader();
      return new Promise(function (resolve) {
        const all = [];
        function nextBatch() {
          reader.readEntries(function (entries) {
            if (!entries || !entries.length) {
              Promise.all(all.map(function (c) { return readDroppedEntry(c, relPath, out); }))
                .then(resolve, resolve);
              return;
            }
            for (let i = 0; i < entries.length; i++) all.push(entries[i]);
            nextBatch();
          }, resolve);
        }
        nextBatch();
      });
    }
    return Promise.resolve();
  }

  window.addEventListener("dragover", function (e) {
    if (e.target && e.target.closest && e.target.closest("#sheet-images")) return;
    const types = e.dataTransfer && e.dataTransfer.types;
    if (types && Array.prototype.indexOf.call(types, "Files") >= 0) e.preventDefault();
  });
  window.addEventListener("drop", function (e) {
    if (e.target && e.target.closest && e.target.closest("#sheet-images")) return;
    const dt = e.dataTransfer;
    if (!dt) return;
    const items = dt.items ? Array.prototype.slice.call(dt.items) : [];
    const entries = items.map(function (it) {
      return typeof it.webkitGetAsEntry === "function" ? it.webkitGetAsEntry() : null;
    }).filter(Boolean);
    const hasDir = entries.some(function (ent) { return ent && ent.isDirectory; });
    if (entries.length && hasDir) {
      e.preventDefault();
      const collected = [];
      Promise.all(entries.map(function (ent) { return readDroppedEntry(ent, "", collected); })).then(function () {
        if (!collected.length) { toast("未在拖入文件夹中找到 .md 文件"); return; }
        const res = importMarkdownEntries(collected, {
          allowPlainSingle: false,
          openSingle: false,
          openFirstIfBlank: true,
          dedup: true,
        });
        toastImportSummary(collected, res, false);
      });
      return;
    }
    const files = Array.prototype.slice.call(dt.files || []);
    const mdFiles = files.filter(function (f) { return !isHiddenOrNonMd(f.name, false); });
    if (!mdFiles.length) return;
    e.preventDefault();
    importFileList(mdFiles, { fromDir: false });
  });
}

function normMdPath(relPath) {
  let p = String(relPath || "").replace(/\\/g, "/");
  p = p.replace(/^(?:raw|primary|document|tree):/i, "").replace(/^\/+/, "");
  p = p.replace(/^storage\/emulated\/\d+\/documents\//i, "");
  p = p.replace(/^(?:pilog|blogs|vault)\//i, "");
  return p;
}

function inferMetaFromRel(relPath, fallbackName) {
  const clean = String(relPath || fallbackName || "")
    .replace(/\\/g, "/")
    .replace(/^(?:raw|primary|document|tree):/i, "")
    .replace(/^\/+/, "")
    .replace(/^storage\/emulated\/\d+\/documents\//i, "");
  const parts = clean.split("/").filter(Boolean);
  const fileName = parts.length ? parts[parts.length - 1] : (fallbackName || "note.md");
  const rawDirs = parts.slice(0, -1);
  let dirParts = rawDirs.slice();
  let postsIdx = -1;
  for (let i = rawDirs.length - 1; i >= 0; i--) {
    if (rawDirs[i].toLowerCase() === "posts") { postsIdx = i; break; }
  }
  if (postsIdx >= 0) {
    dirParts = rawDirs.slice(postsIdx + 1);
  } else {
    let vaultRootIdx = -1;
    for (let i = rawDirs.length - 1; i >= 0; i--) {
      const seg = rawDirs[i].toLowerCase();
      if (seg === "curator" || seg === "books") { vaultRootIdx = i; break; }
    }
    if (vaultRootIdx >= 0) {
      dirParts = rawDirs.slice(vaultRootIdx);
    } else if (dirParts.length && /^(pilog|blogs|vault)$/i.test(dirParts[0])) {
      dirParts.shift();
    }
  }
  const cat = dirParts.length ? cleanCat(dirParts.join("/")) : "";
  const slug = cleanSlug(fileName.replace(/\.(md|markdown|txt)$/i, ""));
  return { fileName: fileName, cat: cat, slug: slug };
}

function isHiddenOrNonMd(relPath, allowPlainSingle) {
  const rel = String(relPath || "").replace(/\\/g, "/");
  const segs = rel.split("/").filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].charAt(0) === ".") return true;
  }
  if (allowPlainSingle) return false;
  return !/\.(md|markdown)$/i.test(segs[segs.length - 1] || "");
}

function sameDraftContent(a, b) {
  const na = buildFile(a).replace(/\r\n?/g, "\n").trim();
  const nb = buildFile(b).replace(/\r\n?/g, "\n").trim();
  return na === nb && pathOf(a) === pathOf(b);
}

function applyParsedToExisting(target, parsed, mtime) {
  const fields = [
    "title", "body", "category", "slug", "date", "time", "sec", "tags",
    "preview", "draft", "previewImage", "featureMode", "featurePath",
    "pin", "pinned", "archived", "highlight", "hidden", "order", "chapters", "view", "extra",
  ];
  fields.forEach(function (k) { target[k] = parsed[k]; });
  if (parsed.order && isFinite(parseFloat(parsed.order))) target.sortRank = parsed.sortRank;
  target.updated = Math.max(Date.now(), Number(mtime) || 0);
}

export function importMarkdownEntries(entries, opts) {
  opts = opts || {};
  const list = Array.isArray(entries) ? entries : [];
  const allowPlainSingle = !!opts.allowPlainSingle && list.length === 1;
  const existingPool = allLiveDrafts();
  const byId = Object.create(null);
  const byPath = Object.create(null);
  const byVaultPath = Object.create(null);

  existingPool.forEach(function (d) {
    byId[d.id] = d;
    byPath[pathOf(d).toLowerCase()] = d;
    if (d.vault && d.vault.path) {
      byVaultPath[normMdPath(d.vault.path).toLowerCase()] = d;
    }
  });

  const res = { created: 0, updated: 0, skipped: 0, failed: 0, imported: [] };
  let activeTouched = false;

  list.forEach(function (entry) {
    if (!entry || typeof entry.text !== "string") { res.failed++; return; }
    const rawRel = entry.relPath || entry.name || "";
    if (isHiddenOrNonMd(rawRel, allowPlainSingle)) { res.skipped++; return; }
    try {
      const meta = inferMetaFromRel(entry.relPath, entry.name);
      const parsed = parseFile(entry.text, meta.fileName);
      if (meta.cat) parsed.category = meta.cat;
      if (meta.slug) parsed.slug = meta.slug;
      parsed.blogPublish = false;
      if (entry.mtime && isFinite(entry.mtime)) {
        parsed.updated = Math.max(parsed.updated || 0, Number(entry.mtime));
      }

      const targetPath = pathOf(parsed).toLowerCase();
      const targetVaultKey = targetPath.replace(/^blogs\//, "");
      let match = null;
      let matchedById = false;
      if (typeof opts.matchById === "function") {
        const mappedId = opts.matchById(entry);
        if (mappedId && byId[mappedId]) { match = byId[mappedId]; matchedById = true; }
      }
      if (!match && byPath[targetPath]) match = byPath[targetPath];
      if (!match && byVaultPath[targetVaultKey]) match = byVaultPath[targetVaultKey];

      if (match && matchedById && opts.fromMirror) {
        const suf = "~" + String(match.id || "").slice(-4).toLowerCase();
        if (suf.length > 1 && String(parsed.slug || "").toLowerCase().endsWith(suf)) {
          parsed.slug = parsed.slug.slice(0, -suf.length);
        }
      }

      if (match && match.backupOf) { res.skipped++; return; }
      if (match) {
        if (opts.dedup !== false && sameDraftContent(match, parsed)) {
          res.skipped++;
          res.imported.push({ draft: match, entry: entry, action: "skipped" });
          return;
        }
        // An external edit must not replace a concurrently edited WebView draft.
        if (opts.fromMirror && (match.syncDirty || (match.vault && match.vault.conflict) ||
            (state.dirty && state.cur && state.cur.id === match.id) ||
            (store.get("syncQueue") || {})[match.id] || entry.localChanged)) {
          archiveLocalCopy(parsed, pathOf(match));
          res.imported.push({ draft: match, entry, action: "skipped" });
          toast("外部修改已存为本机归档副本");
          res.skipped++;
          return;
        }
        applyParsedToExisting(match, parsed, entry.mtime);
        match.syncDirty = !!match.vault;
        persistDraft(match);
        _dfHooks.onDraftChanged(match);
        byPath[pathOf(match).toLowerCase()] = match;
        if (state.cur && state.cur.id === match.id) activeTouched = true;
        res.updated++;
        res.imported.push({ draft: match, entry: entry, action: "updated" });
      } else {
        persistDraft(parsed);
        _dfHooks.onDraftChanged(parsed);
        byId[parsed.id] = parsed;
        byPath[pathOf(parsed).toLowerCase()] = parsed;
        res.created++;
        res.imported.push({ draft: parsed, entry: entry, action: "created" });
      }
    } catch (e) {
      res.failed++;
    }
  });

  const dn = $("#draft-n");
  if (dn) dn.textContent = state.index.ids.length;

  const changedItems = res.imported.filter(function (x) { return x.action !== "skipped"; });
  if (opts.openSingle && list.length === 1 && changedItems.length === 1) {
    const only = changedItems[0].draft;
    openDraft(only, true);
    _dfHooks.hideSheet(false);
    _dfHooks.setView("write");
  } else {
    if (activeTouched) {
      _dfHooks.fillFields();
      _dfHooks.onActiveUpdated();
    } else if (opts.openFirstIfBlank && state.cur && isBlank(state.cur) && changedItems.length) {
      openDraft(changedItems[0].draft, true);
    }
    renderDrafts();
  }

  if (res.created > 0 || res.updated > 0) {
    _dfHooks.onBatchDone(res);
  }
  return res;
}

function toastImportSummary(valid, res, isSingle) {
  if (isSingle && (res.created + res.updated === 1)) {
    toast("已导入 " + valid[0].name + "（默认仅本地保存，不自动发布）");
    return;
  }
  const parts = [];
  if (res.created) parts.push("新增 " + res.created + " 篇");
  if (res.updated) parts.push("更新 " + res.updated + " 篇");
  if (res.skipped) parts.push("跳过 " + res.skipped + " 篇");
  if (res.failed) parts.push("失败 " + res.failed + " 篇");
  toast(parts.length ? "批量导入完成：" + parts.join(" · ") : "没有需要导入的新文件");
}

export function importFileList(fileList, opts) {
  opts = opts || {};
  const files = Array.prototype.slice.call(fileList || []);
  if (!files.length) return Promise.resolve({ created: 0, updated: 0, skipped: 0, failed: 0, imported: [] });
  const isSingle = files.length === 1 && !opts.fromDir;
  const filtered = files.filter(function (f) {
    const rel = f.webkitRelativePath || f.name || "";
    return !isHiddenOrNonMd(rel, isSingle);
  });
  if (!filtered.length) {
    toast("未找到可导入的 .md 文件");
    return Promise.resolve({ created: 0, updated: 0, skipped: files.length, failed: 0, imported: [] });
  }
  return Promise.all(filtered.map(function (f) {
    return f.text().then(function (text) {
      return {
        name: f.name,
        relPath: f.webkitRelativePath || f.name,
        text: text,
        mtime: f.lastModified || Date.now(),
      };
    }, function () { return null; });
  })).then(function (rows) {
    const valid = rows.filter(Boolean);
    const failedRead = rows.length - valid.length;
    if (!valid.length) { toast("读取失败"); return { created: 0, updated: 0, skipped: 0, failed: failedRead, imported: [] }; }
    const res = importMarkdownEntries(valid, {
      allowPlainSingle: isSingle,
      openSingle: isSingle,
      openFirstIfBlank: true,
      dedup: !isSingle,
    });
    res.failed += failedRead;
    toastImportSummary(valid, res, isSingle);
    return res;
  });
}
