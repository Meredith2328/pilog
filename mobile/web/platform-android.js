/* pilog write — Android platform adapter (window.PilogPlatform).
   Loaded cleanly before apps/write/js/main.js; provides Keystore token storage,
   AES-GCM Vault encryption + biometric unlock, Documents/pilog/ .md mirror,
   and native Share sheet export without regex-patching writer JS. */
(function () {
  "use strict";

  var Cap = window.Capacitor;
  var P = (Cap && Cap.Plugins) || {};
  var isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
  var FS = isNative ? P.Filesystem : null;
  var Share = isNative ? P.Share : null;
  var Sec = isNative ? P.PilogSecure : null;

  var PFX = "pilog.write.";
  var TOKEN = PFX + "ghToken";
  var CLOUD_TOKEN = PFX + "cloudToken";
  var APP = "pilog.app.";
  var SPACE = APP + "space";
  var MIRROR_ROOT = "pilog";
  var VAULT_FILE = "vault/vault.json";
  var KDF_ITER = 310000;
  var AUTOLOCK_MS = 60 * 1000;

  var S = Storage.prototype, rawGet = S.getItem, rawSet = S.setItem, rawDel = S.removeItem;
  var LS = window.localStorage, SS = window.sessionStorage;
  function lget(k) { return rawGet.call(LS, k); }
  function lset(k, v) { rawSet.call(LS, k, v); }
  function ldel(k) { rawDel.call(LS, k); }

  var space = rawGet.call(SS, SPACE) === "vault" ? "vault" : "notes";
  if (space === "vault") document.documentElement.classList.add("is-vault", "is-locked");
  var vaultMem = null;
  var tokenLocal = "";
  var cloudTokenLocal = "";

  function routed(k) { return typeof k === "string" && k.indexOf(PFX) === 0; }
  S.getItem = function (k) {
    if (this === LS && k === TOKEN) return tokenLocal || null;
    if (this === LS && k === CLOUD_TOKEN) return cloudTokenLocal || null;
    if (this === LS && vaultMem && routed(k)) return vaultMem.has(k) ? vaultMem.get(k) : null;
    return rawGet.call(this, k);
  };
  S.setItem = function (k, v) {
    v = String(v);
    if (this === LS && k === TOKEN) { tokenLocal = v; secureSet(TOKEN, v); return; }
    if (this === LS && k === CLOUD_TOKEN) { cloudTokenLocal = v; secureSet(CLOUD_TOKEN, v); return; }
    if (this === LS && vaultMem && routed(k)) { vaultMem.set(k, v); vaultDirty(); return; }
    rawSet.call(this, k, v);
    if (this === LS && space === "notes") noteChanged(k, v);
  };
  S.removeItem = function (k) {
    if (this === LS && k === TOKEN) { tokenLocal = ""; secureSet(TOKEN, ""); return; }
    if (this === LS && k === CLOUD_TOKEN) { cloudTokenLocal = ""; secureSet(CLOUD_TOKEN, ""); return; }
    if (this === LS && vaultMem && routed(k)) { vaultMem.delete(k); vaultDirty(); return; }
    rawDel.call(this, k);
    if (this === LS && space === "notes") noteChanged(k, null);
  };

  /* ================= helpers ================= */
  function $(s, r) { return (r || document).querySelector(s); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function toast(msg) {
    var t = $("#toast");
    if (!t) return;
    t.textContent = msg; t.classList.add("is-on");
    clearTimeout(toast.t); toast.t = setTimeout(function () { t.classList.remove("is-on"); }, 2400);
  }
  function api() { return window.__pilogWrite; }
  function b64(bytes) {
    var bin = "";
    for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function unb64(s) {
    var bin = atob(s), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  var DINO = ["........########", ".......##.######", ".......#########", ".......#########",
    ".......#####....", ".......#######..", "#.....#####.....", "#....########...",
    "##..######.#....", "##########......", ".#########......", "..#######.......",
    "...##..##.......", "...#....#.......", "...##...##......"];
  function dinoSvg() {
    var d = "";
    DINO.forEach(function (row, y) {
      row.replace(/#+/g, function (run, x) { d += "M" + x + " " + y + "h" + run.length + "v1h-" + run.length + "z"; });
    });
    return '<svg viewBox="0 0 16 15" shape-rendering="crispEdges" aria-hidden="true"><path fill="currentColor" d="' + d + '"/></svg>';
  }
  function el(html) { var d = document.createElement("div"); d.innerHTML = html.trim(); return d.firstChild; }

  /* ================= secure prefs (token) ================= */
  function secureGet(k) {
    if (!Sec) return Promise.resolve(lget(APP + "plain." + k) || "");
    return Sec.get({ key: k }).then(function (r) { return (r && r.value) || ""; }, function () { return ""; });
  }
  function secureSet(k, v) {
    if (!Sec) { if (v) lset(APP + "plain." + k, v); else ldel(APP + "plain." + k); return Promise.resolve(); }
    return (v ? Sec.set({ key: k, value: v }) : Sec.remove({ key: k })).catch(function () {
      toast("令牌无法写入安全存储");
    });
  }
  function loadToken() {
    function one(k, setLocal) {
      var legacy = lget(k);
      if (legacy) { ldel(k); setLocal(legacy); return secureSet(k, legacy); }
      return secureGet(k).then(function (v) { setLocal(v || ""); });
    }
    return Promise.all([
      one(TOKEN, function (v) { if (!tokenLocal) tokenLocal = v; }),
      one(CLOUD_TOKEN, function (v) { if (!cloudTokenLocal) cloudTokenLocal = v; })
    ]);
  }

  /* ================= notes space: mirror drafts as .md files ================= */
  var mirror = {
    dir: FS ? "DOCUMENTS" : "",
    map: JSON.parse(lget(APP + "mirror") || "{}"),
    queue: {},
    ready: false,
    timer: 0
  };
  function saveMap() { lset(APP + "mirror", JSON.stringify(mirror.map)); }
  function noteChanged(k, v) {
    var m = /^pilog\.write\.d\.(.+)$/.exec(k);
    if (!m || !FS) return;
    mirror.queue[m[1]] = v;
    clearTimeout(mirror.timer);
    mirror.timer = setTimeout(flushMirror, 300);
  }
  function mirrorPath(d, id) {
    var p = api().pathOf(d).replace(/^blogs\//, "");
    for (var other in mirror.map) {
      if (other !== id && mirror.map[other] === MIRROR_ROOT + "/" + p) return MIRROR_ROOT + "/" + p.replace(/\.md$/, "~" + id.slice(-4) + ".md");
    }
    return MIRROR_ROOT + "/" + p;
  }
  function fsWrite(path, data) {
    return FS.writeFile({ path: path, data: data, directory: mirror.dir, encoding: "utf8", recursive: true });
  }
  function fsDelete(path) {
    return FS.deleteFile({ path: path, directory: mirror.dir }).catch(function () { /* already gone */ });
  }
  function writeOne(id, json) {
    var old = mirror.map[id];
    if (json == null) {
      delete mirror.map[id]; saveMap();
      return old ? fsDelete(old) : Promise.resolve();
    }
    var d;
    try { d = JSON.parse(json); } catch (e) { return Promise.resolve(); }
    var isEmpty = !String(d.title || "").trim() && !String(d.body || "").trim();
    if (isEmpty) return old ? writeOne(id, null) : Promise.resolve();
    var path = mirrorPath(d, id);
    return fsWrite(path, api().buildOf(d)).then(function () {
      mirror.map[id] = path; saveMap();
      if (old && old !== path) return fsDelete(old);
    });
  }
  function flushMirror() {
    if (!mirror.ready) return Promise.resolve();
    var q = mirror.queue; mirror.queue = {};
    return Object.keys(q).reduce(function (p, id) {
      return p.then(function () { return writeOne(id, q[id]); });
    }, Promise.resolve()).catch(function (e) {
      if (mirror.dir === "DOCUMENTS") {
        mirror.dir = "EXTERNAL"; lset(APP + "mirrorDir", "EXTERNAL");
        Object.assign(mirror.queue, q);
        return flushMirror();
      }
      toast("同步 .md 文件失败：" + (e && e.message || e));
    });
  }
  function reconcileMirror() {
    if (!FS) return;
    mirror.dir = lget(APP + "mirrorDir") || mirror.dir;
    mirror.ready = true;
    var idx = JSON.parse(lget(PFX + "index") || "{}");
    var ids = idx.ids || [];
    Object.keys(mirror.map).forEach(function (id) { if (ids.indexOf(id) < 0) mirror.queue[id] = null; });
    ids.forEach(function (id) { mirror.queue[id] = lget(PFX + "d." + id); });
    flushMirror().then(showMirrorDir);
  }
  function showMirrorDir() {
    var n = $("#app-mirror-dir");
    if (n) n.textContent = (mirror.dir === "EXTERNAL" ? "Android/data/…/files/" : "Documents/") + MIRROR_ROOT + "/posts/";
  }

  /* ================= vault crypto ================= */
  var vault = { dek: null, file: null, timer: 0, hiddenAt: 0 };
  var enc = new TextEncoder(), dec = new TextDecoder();
  function rand(n) { return crypto.getRandomValues(new Uint8Array(n)); }
  function kek(password, salt, iter) {
    return crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]).then(function (base) {
      return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: salt, iterations: iter },
        base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    });
  }
  function aesKey(raw) { return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]); }
  function seal(key, bytes) {
    var iv = rand(12);
    return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, bytes).then(function (ct) {
      return { iv: b64(iv), ct: b64(new Uint8Array(ct)) };
    });
  }
  function unseal(key, box) {
    return crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv) }, key, unb64(box.ct)).then(function (pt) {
      return new Uint8Array(pt);
    });
  }
  function readVault() {
    if (!FS) return Promise.resolve(JSON.parse(lget(APP + "vault") || "null"));
    return FS.readFile({ path: VAULT_FILE, directory: "DATA", encoding: "utf8" })
      .then(function (r) { return JSON.parse(r.data); }, function () { return null; });
  }
  function writeVault(obj) {
    var text = JSON.stringify(obj);
    if (!FS) { lset(APP + "vault", text); return Promise.resolve(); }
    var tmp = VAULT_FILE + ".tmp";
    return FS.writeFile({ path: tmp, data: text, directory: "DATA", encoding: "utf8", recursive: true }).then(function () {
      return FS.rename({ from: tmp, to: VAULT_FILE, directory: "DATA", toDirectory: "DATA" });
    });
  }
  function wrapDek(password, dek) {
    var salt = rand(16);
    return kek(password, salt, KDF_ITER).then(function (k) { return seal(k, dek); }).then(function (box) {
      return { salt: b64(salt), iter: KDF_ITER, box: box };
    });
  }
  function unwrapDek(password, wrap) {
    return kek(password, unb64(wrap.salt), wrap.iter).then(function (k) { return unseal(k, wrap.box); });
  }
  function sealData(dek) {
    var obj = {};
    vaultMem.forEach(function (v, k) { obj[k] = v; });
    return aesKey(dek).then(function (k) { return seal(k, enc.encode(JSON.stringify(obj))); });
  }
  function vaultDirty() {
    clearTimeout(vault.timer);
    vault.timer = setTimeout(flushVault, 400);
  }
  function flushVault() {
    clearTimeout(vault.timer);
    if (!vaultMem || !vault.dek) return Promise.resolve();
    return sealData(vault.dek).then(function (box) {
      vault.file.data = box;
      return writeVault(vault.file);
    }).catch(function (e) { toast("私密库保存失败：" + (e && e.message || e)); });
  }
  function unlockWith(dek) {
    return aesKey(dek).then(function (k) { return unseal(k, vault.file.data); }).then(function (pt) {
      var obj = JSON.parse(dec.decode(pt));
      vaultMem = new Map(Object.keys(obj).map(function (k) { return [k, obj[k]]; }));
      vault.dek = dek;
    });
  }
  function createVault(password) {
    var dek = rand(32);
    vaultMem = new Map();
    return wrapDek(password, dek).then(function (wrap) {
      vault.dek = dek;
      vault.file = { v: 1, wrap: wrap, bio: false, data: null };
      return flushVault();
    });
  }

  /* ================= space switching ================= */
  function enterVault() { rawSet.call(SS, SPACE, "vault"); location.reload(); }
  function leaveVault() {
    flushVault().then(function () {
      call("setSecure", { on: false });
      rawDel.call(SS, SPACE); location.reload();
    });
  }
  function lockVault() {
    flushVault().then(function () { vaultMem = null; vault.dek = null; location.reload(); });
  }

  /* ================= vault gate (lock screen) ================= */
  function gate() {
    return new Promise(function (resolve) {
      readVault().then(function (file) {
        vault.file = file;
        var fresh = !file;
        var root = el('<div class="vgate" role="dialog" aria-modal="true" aria-labelledby="vg-t">' +
          '<div class="vgate-in"><div class="vgate-brand"><span class="pix">' + dinoSvg() + '</span><span class="brand-t">PILOG·VAULT</span></div>' +
          '<div class="vgate-box">' +
          '<div class="vgate-h"><span class="vgate-lock" aria-hidden="true"></span><span id="vg-t">私密库</span><small>' +
          (fresh ? "首次使用 · 设置密码" : "已加密 · 输入密码解锁") + "</small></div>" +
          '<div class="fld"><label class="lbl" for="vg-pw">密码 <small>至少 6 位 · 无法找回</small></label>' +
          '<input class="inp mono" id="vg-pw" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="done"></div>' +
          (fresh ? '<div class="fld"><label class="lbl" for="vg-pw2">再输一次</label>' +
            '<input class="inp mono" id="vg-pw2" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="done"></div>' : "") +
          '<div class="vg-msg" id="vg-msg"></div>' +
          '<button class="pbtn primary block" type="button" id="vg-go">' + (fresh ? "创建私密库" : "解锁") + "</button>" +
          (!fresh && file.bio && Sec ? '<button class="pbtn block" type="button" id="vg-bio" style="margin-top:12px">用指纹 / 面容解锁</button>' : "") +
          '<button class="pbtn block" type="button" id="vg-back" style="margin-top:12px">返回普通稿件</button>' +
          '<p class="note">私密库的稿件只以加密形式保存在 App 私有目录，不会同步成 .md 文件。密码不保存在任何地方；忘记密码将无法恢复内容。</p>' +
          "</div></div></div>");
        document.body.appendChild(root);
        markReady();
        var pw = $("#vg-pw", root), msg = $("#vg-msg", root), go = $("#vg-go", root);
        function fail(t) { msg.textContent = t; msg.className = "vg-msg is-bad"; go.disabled = false; }
        function done() {
          call("setSecure", { on: true });
          document.documentElement.classList.remove("is-locked");
          root.remove(); resolve();
        }
        function submit() {
          var v = pw.value;
          if (v.length < 6) return fail("密码至少 6 位。");
          go.disabled = true; msg.className = "vg-msg"; msg.textContent = fresh ? "正在创建…" : "正在解锁…";
          if (fresh) {
            if (v !== $("#vg-pw2", root).value) return fail("两次输入的密码不一致。");
            createVault(v).then(done, function (e) { fail("创建失败：" + (e && e.message || e)); });
          } else {
            unwrapDek(v, file.wrap).then(unlockWith).then(done, function () { fail("密码不对。"); });
          }
        }
        go.addEventListener("click", submit);
        root.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.isComposing) submit(); });
        $("#vg-back", root).addEventListener("click", function () { rawDel.call(SS, SPACE); location.reload(); });
        var bio = $("#vg-bio", root);
        function tryBio() {
          msg.className = "vg-msg"; msg.textContent = "";
          Sec.bioUnlock({ title: "解锁私密库" }).then(function (r) { return unlockWith(unb64(r.secret)); })
            .then(done, function (e) { fail((e && e.message) || "生物识别未通过，请输入密码。"); });
        }
        if (bio) { bio.addEventListener("click", tryBio); tryBio(); } else setTimeout(function () { pw.focus(); }, 80);
      });
    });
  }

  /* ================= injected UI ================= */
  /* App-only rows mount in #draft-app-slot (inside #sheet-more, after 外观).
     A write.html without the slot still works: they go into the 更多 sheet body. */
  function appSlot() { return $("#draft-app-slot") || $("#sheet-more .more-body"); }
  function injectNotesUi() {
    var slot = appSlot();
    if (!slot) return;
    slot.appendChild(el('<button class="mrow" type="button" id="app-vault">私密库<small>密码锁</small><span class="go">›</span></button>'));
    $("#app-vault").addEventListener("click", enterVault);
  }
  function injectVaultUi() {
    document.documentElement.classList.add("is-vault");
    var bar = $(".bar"), brand = $("#brand");
    if (bar && brand) {
      var lock = el('<button class="sq vlock" type="button" id="app-lock" aria-label="锁定私密库" title="锁定私密库"></button>');
      brand.insertAdjacentElement("afterend", lock);
      lock.addEventListener("click", lockVault);
      var t = $(".brand-t", brand);
      if (t) t.textContent = "VAULT";
    }
    var slot = appSlot();
    if (!slot) return;
    var box = el('<div>' +
      '<button class="mrow" type="button" id="app-move">从普通稿件移入<small>选择稿件</small><span class="go">›</span></button>' +
      '<div id="app-move-list"></div>' +
      '<button class="mrow" type="button" id="app-bio">指纹解锁<small id="app-bio-s"></small><span class="go">›</span></button>' +
      '<button class="mrow" type="button" id="app-pw">修改密码<span class="go">›</span></button>' +
      '<div id="app-pw-box" hidden><div class="fld" style="margin-top:12px"><label class="lbl" for="app-pw-old">当前密码</label>' +
      '<input class="inp mono" id="app-pw-old" type="password" autocomplete="off"></div>' +
      '<div class="fld"><label class="lbl" for="app-pw-new">新密码 <small>至少 6 位</small></label>' +
      '<input class="inp mono" id="app-pw-new" type="password" autocomplete="off"></div>' +
      '<button class="pbtn primary block" type="button" id="app-pw-go">保存新密码</button></div>' +
      '<button class="mrow" type="button" id="app-leave">锁定并返回普通稿件<span class="go">›</span></button>' +
      "</div>");
    slot.appendChild(box);
    $("#app-leave").addEventListener("click", leaveVault);
    $("#app-move").addEventListener("click", renderMoveList);
    $("#app-move-list").addEventListener("click", function (e) {
      var b = e.target.closest("[data-move]");
      if (b) moveIn(b.dataset.move);
    });
    syncBioBtn();
    $("#app-bio").addEventListener("click", toggleBio);
    $("#app-pw").addEventListener("click", function () { var b = $("#app-pw-box"); b.hidden = !b.hidden; });
    $("#app-pw-go").addEventListener("click", changePassword);
  }
  function syncBioBtn() {
    var b = $("#app-bio"), s = $("#app-bio-s");
    if (!b) return;
    if (!Sec) { b.disabled = true; if (s) s.textContent = "仅 App"; return; }
    if (s) s.textContent = vault.file.bio ? "已开启" : "已关闭";
  }
  function toggleBio() {
    var on = !vault.file.bio;
    var p = on
      ? Sec.bioStatus().then(function (s) {
        if (!s.available) throw new Error("这台设备没有可用的强生物识别");
        return Sec.bioEnroll({ secret: b64(vault.dek), title: "开启指纹解锁" });
      })
      : Sec.bioClear();
    p.then(function () {
      vault.file.bio = on; syncBioBtn();
      return flushVault();
    }).then(function () { toast(on ? "已开启生物识别解锁" : "已关闭生物识别解锁"); },
      function (e) { toast((e && e.message) || "操作未完成"); });
  }
  function changePassword() {
    var a = $("#app-pw-old").value, b = $("#app-pw-new").value;
    if (b.length < 6) { toast("新密码至少 6 位"); return; }
    unwrapDek(a, vault.file.wrap).then(function () { return wrapDek(b, vault.dek); }).then(function (wrap) {
      vault.file.wrap = wrap;
      return flushVault();
    }).then(function () {
      $("#app-pw-old").value = $("#app-pw-new").value = ""; $("#app-pw-box").hidden = true;
      toast("密码已修改");
    }, function () { toast("当前密码不对"); });
  }
  function plainIndex() { return JSON.parse(lget(PFX + "index") || '{"active":null,"ids":[]}'); }
  function renderMoveList() {
    var idx = plainIndex();
    var rows = idx.ids.map(function (id) {
      var d; try { d = JSON.parse(lget(PFX + "d." + id)); } catch (e) { d = null; }
      if (!d) return "";
      var t = String(d.title || "").trim() || String(d.body || "").trim().split("\n")[0].slice(0, 40) || "无标题稿件";
      return '<button class="mrow" type="button" data-move="' + esc(id) + '">' + esc(t) +
        '<small>posts/' + esc(d.category || "") + '</small><span class="go">移入</span></button>';
    }).join("");
    $("#app-move-list").innerHTML = rows || '<p class="note">普通稿件里没有可移入的稿件。</p>';
  }
  function moveIn(id) {
    var json = lget(PFX + "d." + id);
    if (!json) return;
    vaultMem.set(PFX + "d." + id, json);
    api().open(id);
    var idx = plainIndex();
    idx.ids = idx.ids.filter(function (x) { return x !== id; });
    if (idx.active === id) idx.active = idx.ids[0] || null;
    lset(PFX + "index", JSON.stringify(idx));
    ldel(PFX + "d." + id);
    var mapped = mirror.map[id];
    delete mirror.map[id]; saveMap();
    if (FS && mapped) {
      FS.deleteFile({ path: mapped, directory: lget(APP + "mirrorDir") || "DOCUMENTS" }).catch(function () {});
    }
    flushVault().then(function () { toast("已移入私密库，并删除了对应的 .md 文件"); });
  }
  function applyAndroidCopy() {
    var connHdr = $("#conn-hdr-sub");
    if (connHdr) connHdr.textContent = "KEYSTORE";
    var dlBtnT = $("#btn-download-t");
    if (dlBtnT) dlBtnT.textContent = "分享 / 导出 .md";
    var localHint = $("#ex-local-hint");
    if (localHint && localHint.firstChild && localHint.firstChild.nodeType === 3) {
      localHint.firstChild.nodeValue = "导出后放进仓库 ";
    }
    var moreHint = $("#more-storage-hint");
    if (moreHint) {
      moreHint.innerHTML = '稿件镜像至 <code id="app-mirror-dir">Documents/pilog/</code>（私密库除外）；凭证存 Android Keystore。';
    }
  }
  function injectHelp() {
    var help = $("#sheet-help .sheet-b");
    if (!help) return;
    var title = $("#sh-help-t");
    if (title) title.textContent = "使用说明";
    var web = $("ol", help);
    var ol = el("<ol>" +
      "<li><b>本地 .md 文件</b><p>普通稿件镜像至 <code>Documents/pilog/posts/</code>；在「信息」改分类或文件名即重命名；归档后删除会同步删文件。</p></li>" +
      "<li><b>连接器与 Keystore</b><p>在状态胶囊或「设置 → 连接器」管理 Pinotes Hub、GitHub Vault（直写分支）与博客仓库 PR，凭证存 Android Keystore。</p></li>" +
      "<li><b>发布前 Diff 确认</b><p>本地与 Vault 稿件默认不公开；勾选「待发博客」并在「交付 → 待发清单与 Diff」确认后才提交 PR。</p></li>" +
      "<li><b>手势、图片与私密库</b><p>信息 / 写作 / 预览支持左右滑动；标题栏下滑关闭面板。图片镜像至 <code>Documents/pilog/assets/</code>；私密库禁用云端与博客连接器。</p></li>" +
      "</ol>");
    if (web) web.replaceWith(ol); else help.insertBefore(ol, help.firstChild);
  }
  function call(name, arg) {
    if (!Sec || typeof Sec[name] !== "function") return Promise.resolve();
    try { return Promise.resolve(Sec[name](arg)).catch(function () {}); } catch (e) { return Promise.resolve(); }
  }
  function markReady() {
    requestAnimationFrame(function () { requestAnimationFrame(function () { call("ready"); }); });
  }
  function syncTheme() {
    var root = document.documentElement, last = null;
    function push() {
      var dark = root.dataset.theme === "dark";
      if (dark !== last) { last = dark; window.__pilogTheme = dark; call("setTheme", { dark: dark }); }
    }
    push();
    new MutationObserver(push).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  }

  /* ================= native export + links ================= */
  function nativeShare() {
    var w = api(), d = w.current(), name = (w.pathOf(d).split("/").pop()) || "note.md";
    var path = "export/" + name;
    FS.writeFile({ path: path, data: w.build(), directory: "CACHE", encoding: "utf8", recursive: true })
      .then(function () { return FS.getUri({ path: path, directory: "CACHE" }); })
      .then(function (r) { return Share.share({ title: d.title || name, files: [r.uri], dialogTitle: "导出 " + name }); })
      .then(function () { w.markExported(); }, function (e) {
        if (e && /cancel/i.test(e.message || "")) return;
        toast("导出失败：" + (e && e.message || e));
      });
  }
  /* ================= image library mirror (native) ================= */
  /* write.html keeps image originals in IndexedDB and calls these optional hooks
     after import / save / rotate / crop / rename / delete, plus 下载·分享.
     Mirror failures must stay invisible to the page, so the mirror/delete hooks
     swallow everything; the share hook rejects so the page can fall back to a
     browser download. Files are written as base64 because that is the portable
     Capacitor Filesystem form across WebView versions. */
  var ASSET_DIR = MIRROR_ROOT + "/assets/";
  function mirrorDir() { return lget(APP + "mirrorDir") || mirror.dir || "DOCUMENTS"; }
  function blobBytes(blob) {
    if (!blob) return Promise.resolve(new Uint8Array(0));
    if (typeof blob.arrayBuffer === "function") {
      return Promise.resolve(blob.arrayBuffer()).then(function (b) { return new Uint8Array(b); });
    }
    return Promise.resolve(blob instanceof Uint8Array ? blob : new Uint8Array(blob));
  }
  function writeAsset(dir, path, blob) {
    return blobBytes(blob).then(function (bytes) {
      return FS.writeFile({ path: path, data: b64(bytes), directory: dir, encoding: "base64", recursive: true });
    });
  }
  function deleteAsset(dir, path) {
    return FS.deleteFile({ path: path, directory: dir }).catch(function () { /* already gone */ });
  }
  if (isNative && FS) {
    window.__pilogMirrorAsset = function (name, blob) {
      try { writeAsset(mirrorDir(), ASSET_DIR + name, blob).catch(function () {}); } catch (e) { /* optional hook */ }
    };
    window.__pilogDeleteAsset = function (name) {
      try { deleteAsset(mirrorDir(), ASSET_DIR + name).catch(function () {}); } catch (e) { /* optional hook */ }
    };
    window.__pilogRenameAsset = function (oldName, newName, blob) {
      try {
        deleteAsset(mirrorDir(), ASSET_DIR + oldName)
          .then(function () { return writeAsset(mirrorDir(), ASSET_DIR + newName, blob); })
          .catch(function () {});
      } catch (e) { /* optional hook */ }
    };
    window.__pilogShareAsset = function (name, blob) {
      var path = "export/" + name;
      return writeAsset("CACHE", path, blob).then(function () {
        return FS.getUri({ path: path, directory: "CACHE" });
      }).then(function (r) {
        if (!Share) throw new Error("分享不可用");
        return Share.share({ title: name, files: [r.uri], dialogTitle: "分享图片" });
      });
    };
  }

  window.addEventListener("click", function (e) {
    var t = e.target;
    if (isNative && t.closest && t.closest("#btn-download")) {
      e.preventDefault(); e.stopImmediatePropagation(); nativeShare(); return;
    }
    var a = t.closest && t.closest("a[href]");
    if (!a || !isNative) return;
    if (a.id === "brand") { e.preventDefault(); return; }
    var href = a.getAttribute("href");
    if (/^https?:\/\//i.test(href) && !/^https?:\/\/localhost\b/i.test(href)) {
      e.preventDefault(); e.stopImmediatePropagation();
      location.href = href;
    }
  }, true);

  /* ================= lifecycle ================= */
  document.addEventListener("visibilitychange", function () {
    if (space !== "vault" || !vaultMem) return;
    if (document.hidden) { vault.hiddenAt = Date.now(); flushVault(); }
    else if (vault.hiddenAt && Date.now() - vault.hiddenAt > AUTOLOCK_MS) lockVault();
  });
  window.addEventListener("pagehide", function () { if (vaultMem) flushVault(); });

  window.PilogPlatform = {
    isNative: true,
    beforeBoot: function () {
      var pre = Promise.race([loadToken(), new Promise(function (r) { setTimeout(r, 1500); })]);
      syncTheme();
      return (space === "vault" ? pre.then(gate) : pre).catch(function (e) {
        markReady();
        console.error(e);
        toast("启动失败：" + (e && e.message || e));
        throw e;
      });
    },
    afterBoot: function () {
      if (space === "vault") injectVaultUi();
      else {
        injectNotesUi();
        reconcileMirror();
        if (isNative && window.PilogVoice) window.PilogVoice(api(), P.VoiceInput, P.PilogSpeech);
      }
      applyAndroidCopy();
      injectHelp();
      showMirrorDir();
      markReady();
    }
  };
})();
