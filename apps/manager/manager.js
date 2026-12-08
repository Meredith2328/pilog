const $ = s => document.querySelector(s);
let state = { config: {}, nav: [], posts: [], brand: {}, log: [] };
let editingRel = null;
let origSource = "";
let pendingImport = null;   // {mds, images, resolve}

function toast(msg, files) {
  const t = $("#toast");
  let extra = "";
  if (files && files.length) {
    extra = "<br><span class='tf'>影响文件:</span> " + files.map(f => f.path + " (" + f.action + ")").join("，");
  }
  t.innerHTML = msg + extra;
  t.classList.add("show");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove("show"), 3400);
}

async function api(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({ ok: false }));
  if (!data.ok) throw new Error(data.error || "请求失败");
  return data;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

function logChange(label, files) {
  if (files && files.length) {
    state.log.unshift({ t: new Date().toLocaleTimeString(), label, files });
    state.log = state.log.slice(0, 80);
    renderLog();
  }
}

function renderLog() {
  $("#log-count").textContent = state.log.length;
  const box = $("#log-list");
  box.innerHTML = "";
  state.log.forEach(entry => {
    const div = document.createElement("div");
    div.className = "log-item";
    div.innerHTML = "<b>" + esc(entry.t) + " · " + esc(entry.label) + "</b>" +
      entry.files.map(f => '<span class="f act-' + f.action + '">' + esc(f.path) + " · " + f.action + "</span>").join("<br>");
    box.appendChild(div);
  });
}

/* ---------- refresh ---------- */
async function refresh() {
  const [cfg, nav, posts, brand] = await Promise.all([
    api("/api/config"), api("/api/nav"), api("/api/posts"), api("/api/brand"),
  ]);
  state.config = cfg.config;
  state.nav = nav.items;
  state.posts = posts.posts;
  state.brand = brand;
  renderPreview();
  renderConfig();
}

/* ---------- preview ---------- */
const LOGO_URL = () => "/api/file?path=assets/logo.png&t=" + Date.now();
const HEADER_URL = () => "/api/file?path=assets/header.png&t=" + Date.now();

function renderPreview() {
  const cfg = state.config.site || {};
  $("#pv-title").textContent = cfg.title || "";
  $("#pv-sub").textContent = cfg.subtitle || "";
  const banner = $("#pv-banner");
  banner.classList.toggle("is-default", !state.brand.header);
  banner.style.backgroundImage = state.brand.header
    ? "url('" + HEADER_URL() + "')"
    : "url('/img/banner-default.svg')";
  banner.style.backgroundColor = state.brand.header ? "transparent" : "var(--panel)";
  $("#banner-del").style.display = state.brand.header ? "block" : "none";
  $("#pv-logo-img").src = state.brand.logo ? LOGO_URL() : "/img/dino-icon.png";
  const soc = state.config.socials || {};
  $("#pv-socials").innerHTML = Object.entries(soc)
    .filter(([k, v]) => v && k !== "rss")
    .map(([k]) => '<span class="hint" style="border:1px solid var(--hairline);padding:2px 7px">' + esc(k) + "</span>")
    .join(" ");
  renderNav();
  renderCards();
  renderTree();
  $("#pv-footer").textContent = cfg.footer_text || "© " + (cfg.author || "");
}

function renderNav() {
  const box = $("#pv-nav");
  box.innerHTML = "";
  state.nav.forEach((item, i) => {
    const wrap = document.createElement("div");
    wrap.className = "pv-nav-item";
    const childrenHtml = (item.children || []).map((c, ci) =>
      '<div class="nav-child"><div class="nav-edit">' +
      '<label>子项文字</label><input class="nav-label" value="' + esc(c.label) + '">' +
      '<label>链接</label><input class="nav-href" value="' + esc(c.href) + '">' +
      '<button class="btn small" data-act="child-save" data-ci="' + ci + '">保存子项</button>' +
      '<button class="btn small" data-act="child-del" data-ci="' + ci + '">删除子项</button>' +
      "</div></div>"
    ).join("");
    wrap.innerHTML =
      "<span>" + esc(item.label) + "</span>" +
      '<span class="nav-ops">' +
      '<div class="nav-hint">以下保存/取消仅针对导航项「' + esc(item.label) + '」</div>' +
      '<div class="nav-edit"><label>文字</label><input class="nav-label" value="' + esc(item.label) + '">' +
      '<label>链接</label><input class="nav-href" value="' + esc(item.href) + '"></div>' +
      '<div style="display:flex;gap:6px;padding:4px 0">' +
      '<button class="btn small" data-act="save">保存此导航项</button>' +
      '<button class="btn small ghost" data-act="cancel">取消</button>' +
      '<button class="btn small ghost" data-act="child">＋添加子项</button>' +
      '<button class="btn small" data-act="del">删除此项</button></div>' +
      childrenHtml +
      "</span>";
    wrap.addEventListener("click", e => {
      const act = e.target.dataset.act;
      if (!act) return;
      e.stopPropagation();
      const ops = wrap.querySelector(".nav-ops");
      if (act === "save") {
        item.label = ops.querySelector(".nav-label").value.trim() || item.label;
        item.href = ops.querySelector(".nav-href").value.trim() || "/";
        saveNav();
      } else if (act === "cancel") {
        renderNav();
      } else if (act === "del") {
        if (!confirm("删除导航项「" + item.label + "」？")) return;
        state.nav.splice(i, 1);
        saveNav();
      } else if (act === "child") {
        item.children = item.children || [];
        item.children.push({ label: "子项", href: "/" });
        saveNav();
      } else if (act === "child-save") {
        const ci = Number(e.target.dataset.ci);
        const child = item.children[ci];
        const row = e.target.closest(".nav-child");
        child.label = row.querySelector(".nav-label").value.trim() || child.label;
        child.href = row.querySelector(".nav-href").value.trim() || "/";
        saveNav();
      } else if (act === "child-del") {
        const ci = Number(e.target.dataset.ci);
        const child = item.children[ci];
        if (!confirm("删除子项「" + child.label + "」？")) return;
        item.children.splice(ci, 1);
        saveNav();
      }
    });
    box.appendChild(wrap);
  });
  const add = document.createElement("button");
  add.className = "pv-nav-add";
  add.textContent = "＋ 添加导航项";
  add.addEventListener("click", () => {
    state.nav.push({ label: "新页面", href: "/", children: [] });
    saveNav();
  });
  box.appendChild(add);
}

async function saveNav() {
  try {
    const data = await api("/api/nav", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: state.nav }),
    });
    logChange("导航栏", data.files);
    toast("导航栏已保存", data.files);
    renderNav();
  } catch (e) { toast(e.message); }
}

function renderCards() {
  const pinned = state.posts.filter(p => p.pin);
  const main = state.posts.filter(p => !p.pin);
  $("#pin-zone-label").style.display = pinned.length ? "flex" : "none";
  renderGrid($("#pin-grid"), pinned, true);
  renderGrid($("#main-grid"), main, false);
}

function cardHtml(p, pin) {
  const img = p.image ? '/api/file?path=' + encodeURIComponent(p.image) + '&t=' + Date.now() : "";
  return (
    '<div class="card-body">' +
      '<div class="card-meta"><time>' + esc(p.date) + "</time>" +
      (pin ? '<span class="pin-badge">置顶</span>' : "") +
      (p.hidden ? '<span class="pv-hidden">已隐藏</span>' : "") +
      '<span style="margin-left:auto">' + esc(p.folder) + "</span></div>" +
      "<h3>" + esc(p.title) + "</h3>" +
      '<p class="card-pre">' + esc(p.preview || "") + "</p>" +
      '<div class="card-tags">' + (p.tags || []).map(t => "#" + esc(t)).join(" ") + "</div>" +
    "</div>" +
    (img
      ? '<div class="card-img"><img src="' + img + '" alt=""><span class="drop-hint">拖入图片设为预览图</span></div>'
      : "") +
    '<div class="card-hints"><span>拖拽排序 · 跨入置顶区即置顶</span><span>双击编辑</span></div>'
  );
}

function renderGrid(box, posts, pin) {
  box.innerHTML = "";
  posts.forEach(p => {
    const el = document.createElement("article");
    el.className = "pv-card" + (p.highlight ? " is-highlight" : "") +
      (p.hidden ? " is-hidden" : "");
    el.dataset.rel = p.rel;
    el.dataset.pin = pin ? "1" : "0";
    el.innerHTML = cardHtml(p, pin);
    box.appendChild(el);
  });
}

/* ---------- preview tree ---------- */
function renderTree() {
  const root = { name: "root", path: "", children: [] };
  const dirs = { "": root };
  state.posts.forEach(p => {
    const parts = p.rel.split("/");
    let cur = root, acc = "";
    parts.slice(0, -1).forEach(part => {
      acc = acc ? acc + "/" + part : part;
      if (!dirs[acc]) {
        const d = { name: part, path: acc, children: [] };
        dirs[acc] = d;
        cur.children.push(d);
      }
      cur = dirs[acc];
    });
    cur.children.push({ name: p.title, rel: p.rel, post: p, isFile: true });
  });
  const box = $("#pv-tree");
  box.innerHTML = "";
  function renderNode(node) {
    const li = document.createElement("li");
    if (node.isFile) {
      li.className = "file" + (node.post.highlight ? " is-hl" : "");
      li.innerHTML = '<div class="tr"><span class="toggle"></span><span>▤</span>' +
        '<span class="name">' + esc(node.name) + "</span>" +
        (node.post.hidden ? '<span class="pv-hidden">隐藏</span>' : "") +
        '<span class="date">' + esc(node.post.date) + "</span></div>";
      li.dataset.rel = node.rel;
      li.addEventListener("dblclick", () => openEditor(node.rel));
      li.addEventListener("dragover", e => e.preventDefault());
      li.addEventListener("drop", e => {
        e.preventDefault();
        e.stopPropagation();
        importDropped(e.dataTransfer, node.post.folder);
      });
      return li;
    }
    li.className = "folder open";
    li.innerHTML = '<div class="tr"><span class="toggle">▼</span><span>▣</span>' +
      '<span class="name">' + esc(node.name) + "</span></div>";
    const ul = document.createElement("ul");
    node.children.forEach(c => ul.appendChild(renderNode(c)));
    li.appendChild(ul);
    li.querySelector(".tr").addEventListener("click", () => li.classList.toggle("open"));
    li.querySelector(".tr").addEventListener("dragover", e => {
      e.preventDefault();
      li.classList.add("tree-drop");
    });
    li.querySelector(".tr").addEventListener("dragleave", e => {
      if (!e.relatedTarget || !li.querySelector(".tr").contains(e.relatedTarget)) {
        li.classList.remove("tree-drop");
      }
    });
    li.querySelector(".tr").addEventListener("drop", e => {
      e.preventDefault();
      e.stopPropagation();
      li.classList.remove("tree-drop");
      importDropped(e.dataTransfer, node.path);
    });
    return li;
  }
  root.children.forEach(c => box.appendChild(renderNode(c)));
}

/* ---------- drag to reorder (cards) ---------- */
let dstate = null;

function onCardPointerDown(e) {
  const card = e.target.closest(".pv-card");
  if (!card) return;
  if (e.target.closest("button, a, input")) return;
  dstate = { rel: card.dataset.rel, startX: e.clientX, startY: e.clientY, moved: false, ghost: null, card };
  e.preventDefault();
}

function onPointerMove(e) {
  if (!dstate) return;
  if (!dstate.moved && Math.hypot(e.clientX - dstate.startX, e.clientY - dstate.startY) > 6) {
    dstate.moved = true;
    dstate.card.classList.add("is-dragging");
    const ghost = dstate.card.cloneNode(true);
    ghost.classList.add("ghost-card");
    ghost.style.width = dstate.card.offsetWidth + "px";
    document.body.appendChild(ghost);
    dstate.ghost = ghost;
  }
  if (dstate.moved) {
    dstate.ghost.style.left = (e.clientX + 12) + "px";
    dstate.ghost.style.top = (e.clientY + 12) + "px";
    showDropInd(e.clientX, e.clientY);
  }
}

function dropZoneInfo(x, y) {
  for (const zone of [{ box: $("#pin-grid"), pin: true }, { box: $("#main-grid"), pin: false }]) {
    const cards = [...zone.box.querySelectorAll(".pv-card")];
    let index = cards.length;
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect();
      if (r.left <= x && x <= r.right && r.top <= y && y <= r.bottom) {
        index = (y < r.top + r.height / 2) ? i : i + 1;
        break;
      }
    }
    const zr = zone.box.getBoundingClientRect();
    if (zr.width === 0 && zr.height === 0) continue;
    if (x >= zr.left - 20 && x <= zr.right + 20 && y >= zr.top - 30 && y <= zr.bottom + 20) {
      return { pin: zone.pin, index, box: zone.box, cards };
    }
  }
  return null;
}

function showDropInd(x, y) {
  document.querySelectorAll(".drop-ind").forEach(el => el.remove());
  const info = dropZoneInfo(x, y);
  if (!info) return;
  const ind = document.createElement("div");
  ind.className = "drop-ind";
  if (info.index >= info.cards.length) info.box.appendChild(ind);
  else info.box.insertBefore(ind, info.cards[info.index]);
}

async function onPointerUp(e) {
  if (!dstate) return;
  if (dstate.ghost) dstate.ghost.remove();
  dstate.card.classList.remove("is-dragging");
  if (dstate.moved) {
    const info = dropZoneInfo(e.clientX, e.clientY);
    if (info) {
      const srcPin = dstate.card.dataset.pin === "1";
      let pinned = state.posts.filter(p => p.pin).map(p => p.rel);
      let main = state.posts.filter(p => !p.pin).map(p => p.rel);
      const from = srcPin ? pinned : main;
      const idx = from.indexOf(dstate.rel);
      if (idx >= 0) from.splice(idx, 1);
      const target = info.pin ? pinned : main;
      target.splice(Math.min(info.index, target.length), 0, dstate.rel);
      const items = pinned.map(r => ({ rel: r, pin: true }))
        .concat(main.map(r => ({ rel: r, pin: false })));
      try {
        const data = await api("/api/posts/order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items }),
        });
        logChange("文章排版", data.files);
        toast("排版已保存", data.files);
        const posts = await api("/api/posts");
        state.posts = posts.posts;
        renderCards();
        renderTree();
      } catch (err) { toast(err.message); }
    }
  }
  dstate = null;
}

document.addEventListener("pointerdown", onCardPointerDown);
document.addEventListener("pointermove", onPointerMove);
document.addEventListener("pointerup", onPointerUp);

document.addEventListener("dblclick", e => {
  const card = e.target.closest(".pv-card");
  if (card) openEditor(card.dataset.rel);
});

/* ---------- card editing / image drop ---------- */
async function openEditor(rel) {
  editingRel = rel;
  const p = state.posts.find(x => x.rel === rel);
  if (!p) return;
  $("#m-title").value = p.title;
  $("#m-preview").value = "";
  $("#m-tags").value = (p.tags || []).join(", ");
  $("#m-pin").checked = p.pin;
  $("#m-highlight").checked = p.highlight;
  $("#m-hidden").checked = p.hidden;
  $("#m-feature").checked = !!p.feature;
  $("#m-image").value = p.image || "";
  const src = await api("/api/post/source?rel=" + encodeURIComponent(rel));
  $("#m-source").value = src.source;
  origSource = src.source;
  $("#modal-title").textContent = "编辑文章 · " + p.title;
  $("#modal").classList.add("open");
  await loadImagePicker();
}

async function loadImagePicker() {
  const data = await api("/api/list?dir=assets");
  const box = $("#m-img-pick");
  box.innerHTML = "";
  data.images.forEach(img => {
    const el = document.createElement("img");
    el.src = "/api/thumb?path=" + encodeURIComponent(img.path);
    el.title = img.path;
    el.addEventListener("click", () => { $("#m-image").value = img.path; });
    box.appendChild(el);
  });
}

async function saveEditor() {
  const origFeature = (state.posts.find(x => x.rel === editingRel) || {}).feature;
  const updates = {
    title: $("#m-title").value.trim(),
    preview: $("#m-preview").value.trim() || null,
    tags: $("#m-tags").value.split(",").map(s => s.trim()).filter(Boolean),
    pin: $("#m-pin").checked,
    highlight: $("#m-highlight").checked,
    hidden: $("#m-hidden").checked,
    feature: $("#m-feature").checked ? (origFeature || true) : false,
    preview_image: $("#m-image").value.trim() || null,
  };
  const files = [];
  const d1 = await api("/api/post/meta", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rel: editingRel, updates }),
  });
  files.push(...d1.files);
  const src = $("#m-source").value;
  if (src && src !== origSource) {
    const d2 = await api("/api/post/source", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rel: editingRel, source: src }),
    });
    files.push(...d2.files);
  }
  logChange("编辑文章 " + editingRel, files);
  toast("文章已保存", files);
  $("#modal").classList.remove("open");
  const posts = await api("/api/posts");
  state.posts = posts.posts;
  renderCards();
  renderTree();
}

async function uploadPostImage(file) {
  const up = await api("/api/upload", {
    method: "POST",
    headers: { "X-Folder": "assets", "X-Filename": file.name, "X-Replace": "0" },
    body: file,
  });
  const d = await api("/api/post/meta", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rel: editingRel, updates: { preview_image: up.path } }),
  });
  logChange("设置预览图", d.files);
  $("#m-image").value = up.path;
  toast("预览图已设置", d.files);
}

document.addEventListener("dragover", e => {
  const card = e.target.closest(".pv-card");
  if (card || e.target.closest("#pv-logo") || e.target.closest("#pv-banner")) {
    e.preventDefault();
    if (card) card.classList.add("dragover");
  }
});
document.addEventListener("dragleave", e => {
  const card = e.target.closest(".pv-card");
  if (card) card.classList.remove("dragover");
});
document.addEventListener("drop", async e => {
  e.preventDefault();
  const card = e.target.closest(".pv-card");
  if (card) {
    card.classList.remove("dragover");
    const file = e.dataTransfer.files[0];
    if (!file) return;
    editingRel = card.dataset.rel;
    try { await uploadPostImage(file); } catch (err) { toast(err.message); }
    return;
  }
  if (e.target.closest("#pv-logo") || e.target.closest("#pv-banner")) {
    const file = e.dataTransfer.files[0];
    if (!file || !file.type.startsWith("image/")) return;
    const kind = e.target.closest("#pv-logo") ? "logo" : "header";
    try {
      const d = await api("/api/brand", { method: "POST", headers: { "X-Kind": kind }, body: file });
      logChange(kind === "logo" ? "更换头图" : "更换背景图", d.files);
      toast((kind === "logo" ? "头图" : "背景图") + "已替换", d.files);
      await refreshBrand();
    } catch (err) { toast(err.message); }
  }
});

/* ---------- markdown drop into cards with placeholder ---------- */
let mdDrop = null;
const cardsPane = document.getElementById("pv-pane-cards");

function hasFiles(dt) {
  return dt && (dt.types
    ? Array.from(dt.types).indexOf("Files") >= 0
    : !!(dt.files && dt.files.length));
}

function clearMdDrop() {
  mdDrop = null;
  removeImportPlaceholder();
}

cardsPane.addEventListener("dragenter", e => {
  if (!hasFiles(e.dataTransfer)) return;
  mdDrop = { x: e.clientX, y: e.clientY };
  showImportPlaceholder(e.clientX, e.clientY);
});
cardsPane.addEventListener("dragover", e => {
  if (!mdDrop) return;
  e.preventDefault();
  mdDrop.x = e.clientX;
  mdDrop.y = e.clientY;
  showImportPlaceholder(e.clientX, e.clientY);
});
cardsPane.addEventListener("dragleave", e => {
  if (!mdDrop) return;
  if (!e.relatedTarget || !cardsPane.contains(e.relatedTarget)) {
    clearMdDrop();
  }
});
cardsPane.addEventListener("drop", async e => {
  if (!mdDrop) return;
  e.preventDefault();
  e.stopPropagation();
  const grid = e.target.closest("#main-grid") || e.target.closest("#pin-grid");
  const info = dropZoneInfo(mdDrop.x, mdDrop.y) ||
    { pin: !!(grid && grid.id === "pin-grid"), index: 999, box: grid || $("#main-grid") };
  clearMdDrop();
  await importDropped(e.dataTransfer, "", info);
});

// safety net: drag left the window or was canceled (Esc) — clear any UI
let dragLeaveTimer = null;
document.addEventListener("dragleave", e => {
  if (e.relatedTarget) return;
  clearTimeout(dragLeaveTimer);
  dragLeaveTimer = setTimeout(() => {
    clearMdDrop();
    document.querySelectorAll(".tree-drop").forEach(el => el.classList.remove("tree-drop"));
    document.querySelectorAll(".pv-card.dragover").forEach(el => el.classList.remove("dragover"));
  }, 120);
});
document.addEventListener("dragover", () => {
  clearTimeout(dragLeaveTimer);
  dragLeaveTimer = null;
});
document.addEventListener("drop", () => {
  clearTimeout(dragLeaveTimer);
  dragLeaveTimer = null;
  clearMdDrop();
});
function showImportPlaceholder(x, y) {
  removeImportPlaceholder();
  const info = dropZoneInfo(x, y);
  if (!info) return;
  const ph = document.createElement("div");
  ph.className = "import-ph";
  ph.textContent = "松开导入 Markdown";
  if (info.index >= info.cards.length) info.box.appendChild(ph);
  else info.box.insertBefore(ph, info.cards[info.index]);
}
function removeImportPlaceholder() {
  document.querySelectorAll(".import-ph").forEach(el => el.remove());
  document.querySelectorAll(".drop-ind").forEach(el => el.remove());
}

/* ---------- markdown import (shared) ---------- */
async function collectDropped(dt) {
  const items = dt.items ? [...dt.items] : [];
  const out = [];
  async function walk(entry, prefix) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ rel: (prefix ? prefix + "/" : "") + file.name, file });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      const all = [];
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        all.push(...batch);
      } while (batch.length);
      for (const e of all) await walk(e, prefix ? prefix + "/" + entry.name : entry.name);
    }
  }
  for (const item of items) {
    const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
    if (entry) await walk(entry, "");
    else if (item.kind === "file") {
      const f = item.getAsFile();
      if (f) out.push({ rel: f.name, file: f });
    }
  }
  if (!out.length) {
    [...dt.files || []].forEach(f => out.push({ rel: f.name, file: f }));
  }
  return out;
}

async function importDropped(dt, folderPrefix, insertInfo) {
  try {
    const dropped = await collectDropped(dt);
    const rel = rel => (folderPrefix ? folderPrefix + "/" + rel : rel);
    const mds = [];
    const images = [];
    for (const d of dropped) {
      if (d.file.name.toLowerCase().endsWith(".md")) {
        mds.push({ rel: rel(d.rel), text: await d.file.text() });
      } else if (d.file.type.startsWith("image/")) {
        if (d.file.size > 8 * 1024 * 1024) {
          toast("图片过大（>8MB），跳过: " + d.file.name);
          continue;
        }
        const dataUrl = await new Promise((res, rej) => {
          const r = new FileReader();
          r.onload = () => res(r.result);
          r.onerror = rej;
          r.readAsDataURL(d.file);
        });
        images.push({ rel: rel(d.rel), dataBase64: dataUrl });
      }
    }
    if (!mds.length) {
      toast("没有可导入的 Markdown 文件");
      return;
    }
    const analysis = await api("/api/analyze-md", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        files: mds,
        images: images.map(i => ({ rel: i.rel })),
      }),
    });
    pendingImport = { mds, images, insertInfo };
    renderImportDialog(analysis.report, mds, images);
  } catch (err) { toast(err.message); }
}

function renderImportDialog(report, mds, images) {
  const body = $("#import-body");
  body.innerHTML = "";
  const summary = document.createElement("p");
  summary.className = "hint";
  summary.textContent = "将导入 " + mds.length + " 个 Markdown" +
    (images.length ? "、" + images.length + " 张图片" : "") +
    "（保留目录结构）。下面的分析来自这些文件内部的引用：";
  body.appendChild(summary);
  report.forEach(r => {
    const item = document.createElement("div");
    item.className = "import-item";
    item.dataset.rel = r.rel;
    let html = "<h4>" + esc(r.rel) + "</h4>";
    const missingImgs = r.images.filter(i => i.status === "missing");
    const missingLinks = r.links.filter(i => i.status === "missing");
    if (!r.images.length && !r.links.length) {
      html += '<div class="ref-row"><span class="st-found">✓ 无图片引用</span></div>';
    }
    r.images.forEach(img => {
      html += '<div class="ref-row">' +
        (img.status === "found"
          ? '<span class="st-found">✓ 图片</span>'
          : '<span class="st-missing">✗ 图片缺失</span>') +
        "<code>" + esc(img.ref) + "</code>" +
        (img.status === "missing" && missingImgs.length
          ? '<label class="checks"><input type="checkbox" data-strip-img="' + img.i + '"> 移除该引用</label>'
          : "") +
        "</div>";
    });
    r.links.forEach(link => {
      html += '<div class="ref-row">' +
        (link.status === "found"
          ? '<span class="st-found">✓ 引用文章</span>'
          : '<span class="st-missing">✗ 引用的文章未找到</span>') +
        "<code>" + esc(link.ref) + "</code>" +
        (link.status === "missing"
          ? '<label><input type="radio" name="link-' + esc(r.rel) + '-' + link.i + '" value="keep" checked> 保留链接</label>' +
            '<label><input type="radio" name="link-' + esc(r.rel) + '-' + link.i + '" value="strip"> 转为纯文本</label>'
          : "") +
        "</div>";
    });
    item.innerHTML = html;
    body.appendChild(item);
  });
  if (!report.some(r => r.images.some(i => i.status === "missing") || r.links.some(l => l.status === "missing"))) {
    const note = document.createElement("p");
    note.className = "hint";
    note.textContent = "所有引用都能解析，直接确认导入即可。";
    body.appendChild(note);
  }
  $("#import-modal").classList.add("open");
}

$("#import-cancel").addEventListener("click", () => {
  $("#import-modal").classList.remove("open");
  pendingImport = null;
});
$("#import-confirm").addEventListener("click", async () => {
  if (!pendingImport) return;
  const stripImageRefs = {};
  const stripLinkRefs = {};
  document.querySelectorAll("#import-body .import-item").forEach(item => {
    const rel = item.dataset.rel;
    item.querySelectorAll('[data-strip-img]:checked').forEach(cb => {
      stripImageRefs[rel] = stripImageRefs[rel] || [];
      stripImageRefs[rel].push(Number(cb.dataset.stripImg));
    });
    item.querySelectorAll('input[type=radio][value=strip]:checked').forEach(rb => {
      const m = rb.name.match(/link-.*-(\d+)$/);
      if (!m) return;
      stripLinkRefs[rel] = stripLinkRefs[rel] || [];
      stripLinkRefs[rel].push(Number(m[1]));
    });
  });
  const { mds, images, insertInfo } = pendingImport;
  try {
    const d = await api("/api/import-md", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: mds, images, stripImageRefs, stripLinkRefs }),
    });
    logChange("导入 Markdown", d.files);
    toast("导入完成", d.files);
    $("#import-modal").classList.remove("open");
    pendingImport = null;
    await refreshPosts();
    if (insertInfo) await insertImportedAt(insertInfo, mds.map(m => m.rel));
    await refresh();
    await loadImages();
  } catch (err) { toast(err.message); }
});

async function refreshPosts() {
  const posts = await api("/api/posts");
  state.posts = posts.posts;
  renderCards();
  renderTree();
}

async function insertImportedAt(info, rels) {
  if (!info || !rels.length) return;
  let pinned = state.posts.filter(p => p.pin).map(p => p.rel);
  let main = state.posts.filter(p => !p.pin).map(p => p.rel);
  const target = info.pin ? pinned : main;
  const at = Math.min(info.index || target.length, target.length);
  rels.forEach(r => target.splice(at, 0, r));
  const items = pinned.map(r => ({ rel: r, pin: true }))
    .concat(main.map(r => ({ rel: r, pin: false })));
  try {
    const d = await api("/api/posts/order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
    });
    if (d.files.length) logChange("插入文章位置", d.files);
  } catch (e) { /* order only */ }
}

/* ---------- logo / banner ---------- */
async function refreshBrand() {
  const brand = await api("/api/brand");
  state.brand = brand;
  $("#pv-logo-img").src = state.brand.logo ? LOGO_URL() : "/img/dino-icon.png";
  const banner = $("#pv-banner");
  banner.classList.toggle("is-default", !state.brand.header);
  banner.style.backgroundImage = state.brand.header
    ? "url('" + HEADER_URL() + "')"
    : "url('/img/banner-default.svg')";
  banner.style.backgroundColor = state.brand.header ? "transparent" : "var(--panel)";
  $("#banner-del").style.display = state.brand.header ? "block" : "none";
}

function brandFileInput(kind) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.addEventListener("change", async () => {
    const f = input.files[0];
    if (!f) return;
    try {
      const d = await api("/api/brand", { method: "POST", headers: { "X-Kind": kind }, body: f });
      logChange(kind === "logo" ? "更换头图" : "更换背景图", d.files);
      toast((kind === "logo" ? "头图" : "背景图") + "已替换", d.files);
      await refreshBrand();
    } catch (err) { toast(err.message); }
  });
  input.click();
}

$("#pv-logo").addEventListener("click", e => {
  if (e.target.id === "logo-del") return;
  brandFileInput("logo");
});
$("#logo-del").addEventListener("click", async e => {
  e.stopPropagation();
  if (!confirm("恢复默认小恐龙头图？（删除自定义头图）")) return;
  const d = await api("/api/brand?kind=logo", { method: "DELETE" });
  logChange("恢复默认头图", d.files);
  toast("已恢复默认头图", d.files);
  await refreshBrand();
});
$("#pv-banner").addEventListener("click", e => {
  if (e.target.id === "banner-del") return;
  brandFileInput("header");
});
$("#banner-del").addEventListener("click", async e => {
  e.stopPropagation();
  if (!confirm("删除背景长图？")) return;
  const d = await api("/api/brand?kind=header", { method: "DELETE" });
  logChange("删除背景图", d.files);
  toast("背景图已删除", d.files);
  await refreshBrand();
});
$("#pin-clear").addEventListener("click", async () => {
  if (!confirm("取消所有文章的置顶？")) return;
  const items = state.posts.map(p => ({ rel: p.rel, pin: false }));
  const d = await api("/api/posts/order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  });
  logChange("清空置顶", d.files);
  toast("已清空置顶", d.files);
  await refreshPosts();
});

/* ---------- preview view switching ---------- */
document.querySelectorAll(".pv-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".pv-tab").forEach(t => t.classList.toggle("is-active", t === tab));
    document.querySelectorAll(".pv-pane").forEach(p => p.classList.toggle("is-active", p.id === "pv-pane-" + tab.dataset.pvview));
    if (tab.dataset.pvview === "graph") loadGraphPreview();
  });
});

let graphLoaded = false;
async function loadGraphPreview() {
  if (graphLoaded) return;
  $("#graph-loading").style.display = "flex";
  try {
    // Show the last built graph immediately; don't block the preview on a full
    // rebuild. If the underlying posts/config are newer, refreshGraphIfStale()
    // rebuilds in the background and reloads the graph when done.
    let hasGraphData = false;
    try {
      const r = await fetch("/data/graph.json");
      hasGraphData = r.ok;
    } catch (e) { /* treat missing data as needing a build */ }
    if (!hasGraphData) await api("/api/rebuild", { method: "POST" });
    const script = document.createElement("script");
    script.src = "/js/graph.js";
    script.onload = () => {
      if (window.pilogGraph) window.pilogGraph.start();
      $("#graph-loading").style.display = "none";
      graphLoaded = true;
      refreshGraphIfStale();
    };
    document.head.appendChild(script);
  } catch (e) {
    $("#graph-loading").textContent = "图谱加载失败: " + e.message;
  }
}

async function refreshGraphIfStale() {
  try {
    const d = await api("/api/rebuild/if-stale", { method: "POST" });
    if (d.rebuilt && window.pilogGraph && window.pilogGraph.reload) {
      await window.pilogGraph.reload();
    }
  } catch (e) {
    // keep the already-rendered graph; a manual rebuild is still available
  }
}

/* ---------- config tab ---------- */
let cfgEls = {};
function cfgField(section, key, label, opts = {}) {
  const row = document.createElement("div");
  row.className = "cfg-row";
  if (opts.checkbox) {
    row.innerHTML = "<label>" + esc(label) + "</label><input type='checkbox'>";
    cfgEls[section + "." + key] = row.querySelector("input");
  } else if (opts.select) {
    const options = opts.select
      .map(o => Array.isArray(o)
        ? "<option value='" + esc(o[0]) + "'>" + esc(o[1]) + "</option>"
        : "<option value='" + esc(o) + "'>" + esc(o) + "</option>")
      .join("");
    row.innerHTML = "<label>" + esc(label) + "</label><select>" + options + "</select>";
    cfgEls[section + "." + key] = row.querySelector("select");
  } else {
    row.innerHTML = "<label>" + esc(label) + "</label><input type='text'>";
    cfgEls[section + "." + key] = row.querySelector("input");
  }
  return row;
}
function renderConfig() {
  cfgEls = {};
  const grid = $("#cfg-grid");
  grid.innerHTML = "";
  const panels = [
    ["site", "站点", [
      ["title", "标题"], ["subtitle", "副标题"], ["author", "作者"],
      ["base_path", "部署路径 base_path"], ["site_url", "站点绝对地址 site_url"],
      ["footer_text", "页脚文字"], ["cards_per_page", "每页卡片数"],
      ["collapse_threshold", "折叠阈值"], ["use_google_fonts", "Google 字体", { checkbox: true }],
      ["show_dino", "右下角小恐龙", { checkbox: true }],
      ["default_view", "默认视图", { select: [["cards", "卡片视图"], ["tree", "清单视图"], ["graph", "图谱视图"]] }],
    ]],
    ["socials", "社交账号", [
      ["github", "GitHub"], ["x", "X / Twitter"], ["bilibili", "Bilibili"],
      ["weibo", "微博"], ["email", "邮箱"],
    ]],
    ["giscus", "评论 (giscus)", [
      ["enabled", "启用评论", { checkbox: true }], ["repo", "repo"],
      ["repo_id", "repo_id"], ["category", "category"], ["category_id", "category_id"],
      ["mapping", "mapping"], ["lang", "lang"],
    ]],
  ];
  panels.forEach(([section, title, fields]) => {
    const panel = document.createElement("div");
    panel.className = "cfg-panel";
    const body = document.createElement("div");
    body.className = "body";
    fields.forEach(([key, label, opts]) => {
      const row = cfgField(section, key, label, opts || {});
      const el = cfgEls[section + "." + key];
      const val = (state.config[section] || {})[key];
      if (opts && opts.checkbox) el.checked = !!val;
      else el.value = val === undefined || val === null ? "" : String(val);
      body.appendChild(row);
    });
    panel.innerHTML = "<h3>" + esc(title) + "</h3>";
    panel.appendChild(body);
    const path = document.createElement("div");
    path.className = "path";
    path.textContent = "影响文件: config.json";
    panel.appendChild(path);
    grid.appendChild(panel);
  });
  // site assets panel: restore logo / banner
  const assetsPanel = document.createElement("div");
  assetsPanel.className = "cfg-panel";
  const body = document.createElement("div");
  body.className = "body";
  const logoBtn = document.createElement("button");
  logoBtn.className = "btn small";
  logoBtn.id = "restore-logo";
  logoBtn.textContent = "恢复默认头图（小恐龙）";
  logoBtn.style.display = state.brand.logo ? "" : "none";
  body.appendChild(logoBtn);
  const headerBtn = document.createElement("button");
  headerBtn.className = "btn small";
  headerBtn.id = "restore-header";
  headerBtn.textContent = "恢复默认背景（像素横幅）";
  headerBtn.style.display = state.brand.header ? "" : "none";
  body.appendChild(headerBtn);
  assetsPanel.innerHTML = "<h3>站点资源</h3>";
  assetsPanel.appendChild(body);
  const path = document.createElement("div");
  path.className = "path";
  path.textContent = "影响文件: blogs/assets/logo.png · blogs/assets/header.png";
  assetsPanel.appendChild(path);
  grid.appendChild(assetsPanel);
}
$("#cfg-save").addEventListener("click", async () => {
  const updates = { site: {}, socials: {}, giscus: {} };
  Object.entries(cfgEls).forEach(([key, el]) => {
    const [section, field] = key.split(".");
    if (!(section in updates)) return;
    updates[section][field] = el.type === "checkbox" ? el.checked : el.value;
  });
  try {
    const d = await api("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updates }),
    });
    logChange("配置 config.json", d.files);
    toast("配置已保存", d.files);
    state.config = d.config;
    renderPreview();
  } catch (e) { toast(e.message); }
});
$("#cfg-reset").addEventListener("click", async () => {
  if (!confirm("将 config.json 重置为框架默认值？（含标题、路径、社交账号等，可撤销）")) return;
  try {
    const d = await api("/api/config/reset", { method: "POST" });
    logChange("恢复默认配置", d.files);
    toast("已恢复默认配置", d.files);
    state.config = d.config;
    renderPreview();
    renderConfig();
  } catch (e) { toast(e.message); }
});
async function loadPublishConfig() {
  try {
    const d = await api("/api/publish/config");
    $("#pub-repo").value = d.repo || "";
    $("#pub-branch").value = d.branch || "main";
    $("#pub-status").textContent = d.has_token ? "令牌已就绪（已本地保存）" : "尚未配置令牌";
  } catch (e) { /* ignore */ }
}
$("#pub-save").addEventListener("click", async () => {
  const body = { repo: $("#pub-repo").value.trim(), branch: $("#pub-branch").value.trim() };
  if ($("#pub-token").value.trim()) body.token = $("#pub-token").value.trim();
  try {
    const d = await api("/api/publish/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    logChange("发布配置", d.files);
    $("#pub-token").value = "";
    $("#pub-status").textContent = d.has_token ? "令牌已就绪（已本地保存）" : "尚未配置令牌";
    toast("发布配置已保存", d.files);
  } catch (e) { toast(e.message); }
});
async function executePublishPush() {
  const btn = $("#pub-go");
  const cbtn = $("#pub-confirm");
  btn.disabled = true;
  cbtn.disabled = true;
  $("#pub-status").textContent = "发布中…（构建 + 提交 + 推送）";
  $("#pub-output").textContent = "";
  try {
    const d = await api("/api/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: $("#pub-message").value.trim() }),
    });
    $("#pub-output").textContent = d.output || "";
    $("#pub-status").textContent = d.ok ? "发布成功 ✓" : "发布失败";
    toast(d.ok ? "发布成功，等待 GitHub Actions 部署" : "发布失败: " + (d.error || ""), d.files);
  } catch (e) {
    $("#pub-status").textContent = "发布失败";
    toast(e.message);
  } finally {
    $("#pub-modal").classList.remove("open");
    btn.disabled = false;
    cbtn.disabled = false;
  }
}

function renderDiffLines(text) {
  if (!text || !text.trim()) return '<span class="pub-diff-line">（无可显示的文本 Diff）</span>';
  return text.split("\n").map(line => {
    const cls = line.startsWith("+") && !line.startsWith("+++") ? "pub-diff-add"
      : line.startsWith("-") && !line.startsWith("---") ? "pub-diff-del"
      : line.startsWith("@@") || line.startsWith("diff ") ? "pub-diff-hunk" : "";
    return '<span class="pub-diff-line ' + cls + '">' + esc(line || " ") + '</span>';
  }).join("");
}

$("#pub-go").addEventListener("click", async () => {
  const btn = $("#pub-go");
  btn.disabled = true;
  $("#pub-status").textContent = "正在生成待发布清单与 Diff…";
  try {
    const pv = await api("/api/publish/preview");
    const files = pv.files || [];
    $("#pub-preview-summary").textContent = pv.summary || `待推送 ${files.length} 个变更项（二次确认后提交推送）`;
    $("#pub-preview-files").innerHTML = files.length
      ? files.map(f => '<div class="pub-file-item"><b>[' + esc(f.status || "M") + ']</b> <span>' + esc(f.path || "") + '</span></div>').join("")
      : '<div>工作区无待提交源码改动（构建结果仍将按配置同步）。</div>';
    $("#pub-preview-diff").innerHTML = renderDiffLines(pv.diff || "");
    $("#pub-confirm").disabled = false;
    $("#pub-modal").classList.add("open");
    $("#pub-status").textContent = "请核对清单并二次确认";
  } catch (e) {
    toast("生成 Diff 预览失败: " + e.message);
    $("#pub-status").textContent = "预览失败";
  } finally {
    btn.disabled = false;
  }
});
$("#pub-cancel").addEventListener("click", () => {
  $("#pub-modal").classList.remove("open");
  $("#pub-status").textContent = "已取消发布";
});
$("#pub-confirm").addEventListener("click", executePublishPush);
document.addEventListener("click", async e => {
  if (e.target.id === "restore-logo") {
    if (!confirm("恢复默认小恐龙头图？（删除自定义头图）")) return;
    const d = await api("/api/brand?kind=logo", { method: "DELETE" });
    logChange("恢复默认头图", d.files);
    toast("已恢复默认头图", d.files);
    await refreshBrand();
    renderConfig();
  } else if (e.target.id === "restore-header") {
    if (!confirm("恢复默认像素横幅？（删除自定义背景图）")) return;
    const d = await api("/api/brand?kind=header", { method: "DELETE" });
    logChange("恢复默认背景", d.files);
    toast("已恢复默认背景", d.files);
    await refreshBrand();
    renderConfig();
  }
});

/* ---------- undo / redo / rebuild / log ---------- */
$("#btn-undo").addEventListener("click", async () => {
  const d = await api("/api/undo", { method: "POST" });
  if (d.files.length) {
    state.log.shift();
    toast("已撤销", d.files);
    logChange("撤销", d.files);
    renderLog();
    await refresh();
  } else toast("没有可撤销的操作");
});
$("#btn-redo").addEventListener("click", async () => {
  const d = await api("/api/redo", { method: "POST" });
  if (d.files.length) {
    toast("已重做", d.files);
    logChange("重做", d.files);
    await refresh();
  } else toast("没有可重做的操作");
});
$("#btn-rebuild").addEventListener("click", async () => {
  $("#btn-rebuild").disabled = true;
  try {
    const d = await api("/api/rebuild", { method: "POST" });
    toast("构建完成 " + d.duration + "s，打开博客查看效果");
  } catch (e) { toast(e.message); }
  $("#btn-rebuild").disabled = false;
});

function openLog(open) {
  $("#drawer").classList.toggle("open", open);
  $("#drawer-mask").classList.toggle("open", open);
  if (open) renderLog();
}
$("#btn-log").addEventListener("click", () => {
  openLog(!$("#drawer").classList.contains("open"));
});
$("#drawer-close").addEventListener("click", () => openLog(false));
$("#drawer-mask").addEventListener("click", () => openLog(false));

document.addEventListener("keydown", e => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); $("#btn-undo").click(); }
  if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); $("#btn-redo").click(); }
  if (mod && e.key.toLowerCase() === "s") {
    e.preventDefault();
    if ($("#modal").classList.contains("open")) saveEditor();
    else if ($("#import-modal").classList.contains("open")) $("#import-confirm").click();
    else if (document.querySelector("#tab-config").classList.contains("is-active")) $("#cfg-save").click();
    else $("#btn-rebuild").click();
  }
  if (e.key === "Escape") {
    $("#modal").classList.remove("open");
    $("#import-modal").classList.remove("open");
    $("#text-modal").classList.remove("open");
    openLog(false);
  }
});

/* ---------- top tabs ---------- */
document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.toggle("is-active", t === tab));
    document.querySelectorAll(".layout").forEach(l => l.classList.toggle("is-active", l.id === "tab-" + tab.dataset.tab));
  });
});

/* ---------- modal buttons ---------- */
$("#m-cancel").addEventListener("click", () => $("#modal").classList.remove("open"));
$("#m-save").addEventListener("click", saveEditor);
$("#m-img-upload").addEventListener("click", () => $("#m-img-file").click());
$("#m-img-file").addEventListener("change", async e => {
  const f = e.target.files[0];
  if (f) await uploadPostImage(f);
  e.target.value = "";
});
$("#m-img-clear").addEventListener("click", () => { $("#m-image").value = ""; });

/* ---------- files tab ---------- */
let imgState = { folder: "", current: null, img: null, drawScale: 1, crop: null, tool: "crop", annos: [], annoColor: "#1a73e8", list: [] };
const canvas = $("#editor-canvas");
const ctx = canvas.getContext("2d");
const box = $("#canvas-box");
let pendingTextPoint = null;

async function loadTree() {
  const data = await api("/api/tree");
  const tree = $("#folder-tree");
  tree.innerHTML = "";
  const rootItem = document.createElement("div");
  rootItem.className = "folder-item";
  rootItem.dataset.path = "";
  rootItem.textContent = "▣ 根目录";
  rootItem.addEventListener("click", () => selectFolder(""));
  tree.appendChild(rootItem);
  function add(items, depth) {
    items.forEach(d => {
      const div = document.createElement("div");
      div.className = "folder-item";
      div.dataset.path = d.path;
      div.innerHTML = '<span style="opacity:.45">' + "└ ".repeat(depth) + "</span>▣ " + esc(d.name);
      div.addEventListener("click", () => selectFolder(d.path));
      tree.appendChild(div);
      if (d.children.length) add(d.children, depth + 1);
    });
  }
  add(data.dirs, 0);
  if (!imgState.folder && data.dirs.length) selectFolder(data.dirs[0].path);
  else if (!imgState.folder) selectFolder("");
}

async function selectFolder(path) {
  imgState.folder = path;
  document.querySelectorAll(".folder-item").forEach(el => el.classList.toggle("is-active", el.dataset.path === path));
  $("#current-dir").textContent = "文件 — " + (path || "根目录");
  await loadImages();
}

async function loadImages() {
  const data = await api("/api/list?dir=" + encodeURIComponent(imgState.folder));
  imgState.list = data.images;
  const grid = $("#image-grid");
  grid.innerHTML = "";
  if (!data.images.length) grid.innerHTML = '<div class="empty">这个目录还没有图片</div>';
  data.images.forEach(img => {
    const div = document.createElement("div");
    div.className = "thumb";
    div.dataset.path = img.path;
    div.innerHTML = '<img loading="lazy" src="/api/thumb?path=' + encodeURIComponent(img.path) + "&t=" + img.mtime + '" alt="">' +
      '<span class="tname">' + esc(img.name) + "</span>";
    div.addEventListener("click", () => selectImage(img));
    grid.appendChild(div);
  });
  const docs = $("#docs-list");
  docs.innerHTML = "";
  if (data.docs && data.docs.length) {
    docs.innerHTML = "<h4>Markdown 文件</h4>";
    data.docs.forEach(doc => {
      const row = document.createElement("div");
      row.className = "doc-row";
      row.innerHTML = '<span>▤</span><span class="dpath">' + esc(doc.path) + "</span>" +
        '<span class="dopen">打开</span>';
      row.addEventListener("click", () => {
        const p = state.posts.find(p => p.file === doc.path);
        if (p) openEditor(p.rel);
        else window.open("/" + doc.path.replace(/\.md$/, ".html"), "_blank");
      });
      docs.appendChild(row);
    });
  }
}

async function uploadBlob(blob, name, replace) {
  const d = await api("/api/upload", {
    method: "POST",
    headers: { "X-Folder": imgState.folder, "X-Filename": name, "X-Replace": replace ? "1" : "0" },
    body: blob,
  });
  logChange("导入图片", d.files);
  toast(replace ? "已替换 " + d.name : "已导入 " + d.name, d.files);
  await loadImages();
}

$("#dropzone").addEventListener("click", e => {
  if (e.target.tagName === "INPUT") return;
  $("#file-input").click();
});
$("#dropzone").addEventListener("dragover", e => { e.preventDefault(); $("#dropzone").classList.add("dragover"); });
$("#dropzone").addEventListener("dragleave", () => $("#dropzone").classList.remove("dragover"));
$("#dropzone").addEventListener("drop", async e => {
  e.preventDefault();
  $("#dropzone").classList.remove("dragover");
  const dt = e.dataTransfer;
  const hasMd = Array.from(dt.files || []).some(f => f.name.toLowerCase().endsWith(".md"));
  if (hasMd) {
    await importDropped(dt, imgState.folder || "");
  } else {
    handleFiles(dt.files);
  }
});
$("#file-input").addEventListener("change", async e => {
  const files = [...e.target.files];
  if (files.some(f => f.name.toLowerCase().endsWith(".md"))) {
    const dt = { files, items: [] };
    await importDropped(dt, imgState.folder || "");
  } else {
    handleFiles(files);
  }
  e.target.value = "";
});

async function handleFiles(files) {
  for (const f of files) {
    if (!f.type.startsWith("image/")) continue;
    await uploadBlob(f, f.name, $("#replace-check").checked);
  }
}

async function selectImage(img) {
  imgState.current = img;
  imgState.annos = [];
  imgState.crop = null;
  $("#editor").hidden = false;
  $("#editor-empty").hidden = true;
  document.querySelectorAll(".thumb").forEach(el => el.classList.toggle("is-active", el.dataset.path === img.path));
  const res = await fetch("/api/file?path=" + encodeURIComponent(img.path) + "&t=" + img.mtime);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.onload = () => {
    imgState.img = image;
    $("#zoom").value = 100;
    $("#zoom-label").textContent = "100%";
    updateSnippets();
    draw();
  };
  image.src = url;
}

function draw() {
  const img = imgState.img;
  if (!img) return;
  const zoom = Number($("#zoom").value) / 100;
  const fit = Math.min(box.clientWidth / img.naturalWidth, box.clientHeight / img.naturalHeight);
  imgState.drawScale = fit * zoom;
  canvas.width = box.clientWidth;
  canvas.height = box.clientHeight;
  ctx.imageSmoothingEnabled = !(img.naturalWidth <= 128 && img.naturalHeight <= 128);
  ctx.fillStyle = "#f1f3f4";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const w = img.naturalWidth * imgState.drawScale;
  const h = img.naturalHeight * imgState.drawScale;
  const ox = (canvas.width - w) / 2;
  const oy = (canvas.height - h) / 2;
  ctx.drawImage(img, ox, oy, w, h);
  const s = imgState.drawScale;
  ctx.font = "14px " + (imgState.annoFont || "Consolas");
  imgState.annos.forEach(a => {
    if (a.type === "text") {
      ctx.font = a.size * s + "px " + (a.font || "Consolas");
      ctx.fillStyle = a.color;
      ctx.textBaseline = "top";
      ctx.fillText(a.text, ox + a.x * s, oy + a.y * s);
    } else if (a.type === "brush") {
      ctx.strokeStyle = a.color;
      ctx.lineWidth = Math.max(1, a.size * s);
      ctx.lineCap = "round";
      ctx.beginPath();
      a.pts.forEach((pt, i) => {
        const px = ox + pt.x * s, py = oy + pt.y * s;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    }
  });
  const boxRect = $("#crop-rect");
  if (imgState.crop) {
    boxRect.style.display = "block";
    boxRect.style.left = (ox + imgState.crop.x * s) + "px";
    boxRect.style.top = (oy + imgState.crop.y * s) + "px";
    boxRect.style.width = (imgState.crop.w * s) + "px";
    boxRect.style.height = (imgState.crop.h * s) + "px";
  } else boxRect.style.display = "none";
  const outScale = Number($("#out-scale").value);
  $("#info-size").textContent = Math.round(img.naturalWidth * outScale) + "×" + Math.round(img.naturalHeight * outScale) + "px";
}

function drawAnnos(octx, sx, sy, sw, sh, outScale, dx, dy) {
  const s = outScale;
  imgState.annos.forEach(a => {
    if (a.type === "text") {
      octx.font = a.size * s + "px " + (a.font || "Consolas");
      octx.fillStyle = a.color;
      octx.textBaseline = "top";
      octx.fillText(a.text, dx + (a.x - sx) * s, dy + (a.y - sy) * s);
    } else if (a.type === "brush") {
      octx.strokeStyle = a.color;
      octx.lineWidth = Math.max(1, a.size * s);
      octx.lineCap = "round";
      octx.beginPath();
      a.pts.forEach((pt, i) => {
        const px = dx + (pt.x - sx) * s, py = dy + (pt.y - sy) * s;
        if (i === 0) octx.moveTo(px, py);
        else octx.lineTo(px, py);
      });
      octx.stroke();
    }
  });
}

$("#zoom").addEventListener("input", () => { $("#zoom-label").textContent = $("#zoom").value + "%"; draw(); });

document.querySelectorAll(".tool-btn[data-tool]").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tool-btn[data-tool]").forEach(b => b.classList.remove("is-active"));
    btn.classList.add("is-active");
    imgState.tool = btn.dataset.tool;
    $("#crop-rect").style.display = "none";
  });
});

const PALETTE = ["#1a73e8", "#3c4043", "#c5221f", "#188038", "#fbbc04", "#ffffff"];
const swatches = $("#swatches");
PALETTE.forEach(c => {
  const s = document.createElement("span");
  s.className = "swatch" + (c === imgState.annoColor ? " is-active" : "");
  s.style.background = c;
  s.addEventListener("click", () => {
    imgState.annoColor = c;
    document.querySelectorAll(".swatch").forEach(x => x.classList.toggle("is-active", x === s));
  });
  swatches.appendChild(s);
});
$("#anno-size").addEventListener("change", () => draw());
$("#anno-font").addEventListener("change", () => draw());
$("#anno-clear").addEventListener("click", () => {
  if (imgState.annos.length && !confirm("清除该图片上的全部文字/画笔批注？")) return;
  imgState.annos = [];
  draw();
});

let drag = null;
let brushPoints = null;
canvas.addEventListener("pointerdown", e => {
  if (!imgState.img) return;
  const r = canvas.getBoundingClientRect();
  const ox = (canvas.width - imgState.img.naturalWidth * imgState.drawScale) / 2;
  const oy = (canvas.height - imgState.img.naturalHeight * imgState.drawScale) / 2;
  const px = (e.clientX - r.left - ox) / imgState.drawScale;
  const py = (e.clientY - r.top - oy) / imgState.drawScale;
  if (imgState.tool === "text") {
    pendingTextPoint = { x: px, y: py };
    $("#text-modal").classList.add("open");
    $("#t-text").focus();
    return;
  }
  if (imgState.tool === "brush") {
    brushPoints = [{ x: px, y: py }];
    canvas.setPointerCapture(e.pointerId);
    return;
  }
  if (px < 0 || py < 0 || px > imgState.img.naturalWidth || py > imgState.img.naturalHeight) return;
  drag = { x0: px, y0: py };
});
canvas.addEventListener("pointermove", e => {
  if (!imgState.img) return;
  const r = canvas.getBoundingClientRect();
  const ox = (canvas.width - imgState.img.naturalWidth * imgState.drawScale) / 2;
  const oy = (canvas.height - imgState.img.naturalHeight * imgState.drawScale) / 2;
  const px = Math.max(0, Math.min(imgState.img.naturalWidth, (e.clientX - r.left - ox) / imgState.drawScale));
  const py = Math.max(0, Math.min(imgState.img.naturalHeight, (e.clientY - r.top - oy) / imgState.drawScale));
  if (brushPoints) {
    brushPoints.push({ x: px, y: py });
    draw();
    return;
  }
  if (!drag) return;
  imgState.crop = { x: Math.min(drag.x0, px), y: Math.min(drag.y0, py), w: Math.abs(px - drag.x0), h: Math.abs(py - drag.y0) };
  draw();
});
window.addEventListener("pointerup", () => {
  if (brushPoints) {
    if (brushPoints.length > 1) {
      imgState.annos.push({ type: "brush", pts: brushPoints, color: imgState.annoColor, size: Number($("#anno-size").value) });
    }
    brushPoints = null;
    draw();
  }
  drag = null;
});

$("#t-cancel").addEventListener("click", () => { $("#text-modal").classList.remove("open"); pendingTextPoint = null; });
$("#t-ok").addEventListener("click", () => {
  const text = $("#t-text").value.trim();
  if (text && pendingTextPoint) {
    imgState.annos.push({
      type: "text",
      x: pendingTextPoint.x, y: pendingTextPoint.y,
      text,
      size: Number($("#anno-size").value),
      font: $("#anno-font").value,
      color: imgState.annoColor,
    });
  }
  $("#text-modal").classList.remove("open");
  $("#t-text").value = "";
  pendingTextPoint = null;
  draw();
});

function exportBlob(kind) {
  return new Promise((resolve, reject) => {
    const img = imgState.img;
    if (!img) return reject(new Error("no image"));
    const outScale = Number($("#out-scale").value);
    let sw, sh, sx, sy;
    if (kind === "crop" && imgState.crop && imgState.crop.w > 4 && imgState.crop.h > 4) {
      sx = Math.round(imgState.crop.x); sy = Math.round(imgState.crop.y);
      sw = Math.round(imgState.crop.w); sh = Math.round(imgState.crop.h);
    } else if (kind === "crop") return reject(new Error("请先拖拽选区"));
    else { sx = 0; sy = 0; sw = img.naturalWidth; sh = img.naturalHeight; }
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(sw * outScale));
    out.height = Math.max(1, Math.round(sh * outScale));
    const octx = out.getContext("2d");
    octx.imageSmoothingEnabled = outScale < 1 ? false : !(sw <= 128 && sh <= 128);
    octx.drawImage(img, sx, sy, sw, sh, 0, 0, out.width, out.height);
    drawAnnos(octx, sx, sy, sw, sh, outScale, 0, 0);
    const isJpg = /\.jpe?g$/i.test(imgState.current.name);
    out.toBlob(b => (b ? resolve(b) : reject(new Error("导出失败"))), isJpg ? "image/jpeg" : "image/png", 0.92);
  });
}

$("#btn-crop").addEventListener("click", async () => {
  try { const blob = await exportBlob("crop"); await uploadBlob(blob, imgState.current.name, true); }
  catch (e) { toast(e.message); }
});
$("#btn-scale").addEventListener("click", async () => {
  try { const blob = await exportBlob("full"); await uploadBlob(blob, imgState.current.name, true); }
  catch (e) { toast(e.message); }
});
$("#btn-rotate").addEventListener("click", async () => {
  const img = imgState.img;
  if (!img) return;
  const out = document.createElement("canvas");
  out.width = img.naturalHeight; out.height = img.naturalWidth;
  const octx = out.getContext("2d");
  octx.translate(out.width, 0);
  octx.rotate(Math.PI / 2);
  octx.drawImage(img, 0, 0);
  drawAnnos(octx, 0, 0, img.naturalWidth, img.naturalHeight, 1, 0, 0);
  imgState.annos = [];
  const isJpg = /\.jpe?g$/i.test(imgState.current.name);
  out.toBlob(async b => { await uploadBlob(b, imgState.current.name, true); }, isJpg ? "image/jpeg" : "image/png", 0.92);
});
$("#btn-saveas").addEventListener("click", async () => {
  const name = prompt("另存为文件名（含扩展名）:", imgState.current.name.replace(/(\.[^.]+)$/, "-new$1"));
  if (!name) return;
  try { const blob = await exportBlob("full"); await uploadBlob(blob, name, false); }
  catch (e) { toast(e.message); }
});
$("#btn-replace").addEventListener("click", () => $("#replace-input").click());
$("#replace-input").addEventListener("change", async e => {
  const f = e.target.files[0];
  if (f) await uploadBlob(f, imgState.current.name, true);
  e.target.value = "";
});
$("#btn-delete").addEventListener("click", async () => {
  if (!imgState.current) return;
  if (!confirm("删除图片 " + imgState.current.name + " ？可撤销。")) return;
  const d = await api("/api/file?path=" + encodeURIComponent(imgState.current.path), { method: "DELETE" });
  logChange("删除图片", d.files);
  imgState.current = null;
  imgState.img = null;
  $("#editor").hidden = true;
  $("#editor-empty").hidden = false;
  toast("已删除", d.files);
  await loadImages();
});

function updateSnippets() {
  const c = imgState.current;
  if (!c) return;
  $("#snippet-wiki").textContent = "![[" + c.name + "]]";
  $("#snippet-md").textContent = "![" + c.name.replace(/\.[^.]+$/, "") + "](" + c.path + ")";
}
document.querySelectorAll("[data-copy]").forEach(btn => {
  btn.addEventListener("click", async () => {
    const text = $("#" + btn.dataset.copy).textContent;
    try { await navigator.clipboard.writeText(text); toast("已复制"); }
    catch (e) { toast("复制失败，请手动选择"); }
  });
});
window.addEventListener("resize", () => draw());

refresh().catch(e => toast(e.message));
loadTree().catch(e => toast(e.message));
