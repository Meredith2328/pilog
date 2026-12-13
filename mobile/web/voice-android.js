/* Android-only voice controls. Credentials never enter the writer's storage. */
(function () {
  "use strict";

  window.PilogVoice = function installVoice(api, input, speech) {
    var $ = function (s) { return document.querySelector(s); };
    var body = $("#f-body");
    var row = $("#view-write .doc-sub");
    var slot = $("#draft-app-slot") || $("#sheet-more .more-body");
    if (!body || !row || !slot || (!input && !speech)) return;
    var vault = function () { return document.documentElement.classList.contains("is-vault"); };
    var prefKey = "pilog.app.voice";
    var prefs = { provider: "system", lang: "zh-CN", voiceId: "" };
    try {
      var saved = JSON.parse(localStorage.getItem(prefKey) || "{}");
      prefs.provider = saved.provider === "minimax" ? "minimax" : "system";
      prefs.lang = ["zh-CN", "en-US", "ja-JP"].includes(saved.lang) ? saved.lang : "zh-CN";
      prefs.voiceId = typeof saved.voiceId === "string" ? saved.voiceId : "";
    } catch (_) { /* Use defaults. */ }
    var busy = false, listening = false;
    var report = function (msg) {
      var t = $("#toast");
      t.textContent = msg;
      t.classList.add("is-on");
      clearTimeout(report.timer);
      report.timer = setTimeout(function () { t.classList.remove("is-on"); }, 2800);
    };
    var controls = document.createElement("div");
    controls.className = "voice-actions";
    controls.setAttribute("aria-label", "语音");
    // Fixed markup, no note text or credentials inserted here.
    controls.innerHTML = '<button id="voice-input" class="stage-chip" type="button" title="语音转文字">听写</button>' +
      '<button id="voice-read" class="stage-chip" type="button" title="朗读选中文字或正文">朗读</button>';
    row.appendChild(controls);
    var mic = $("#voice-input"), reader = $("#voice-read");
    mic.hidden = !input;
    reader.hidden = !speech;
    var resetReader = function () { reader.textContent = "朗读"; reader.setAttribute("aria-pressed", "false"); };

    mic.addEventListener("click", async function () {
      if (vault() || listening || busy || !api.current()) return;
      var draft = api.current().id, value = body.value;
      var start = body.selectionStart, end = body.selectionEnd;
      listening = true;
      mic.disabled = true;
      try {
        var r = await input.recognize({ language: prefs.lang });
        if (!r || !r.text || r.cancelled || vault()) return;
        if (!api.current() || api.current().id !== draft || body.value !== value) {
          report("稿件已变化，未插入听写结果");
          return;
        }
        body.focus();
        body.setSelectionRange(start, end);
        // Use the platform edit command when available so the editor can undo it.
        var inserted = false;
        try { inserted = document.execCommand("insertText", false, r.text); } catch (_) {}
        if (!inserted) {
          body.setRangeText(r.text, start, end, "end");
          body.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } catch (e) {
        report(e && e.code === "UNAVAILABLE" ? "这台手机没有可用的系统听写服务" :
          e && e.code === "NO_MATCH" ? "没听清，再试一次吧" : "听写失败，请重试");
      } finally { listening = false; mic.disabled = false; }
    });

    function spokenText(selected) {
      var source = (selected ? body.value.slice(body.selectionStart, body.selectionEnd) : body.value).trim();
      if (!source) return "";
      var template = document.createElement("template");
      template.innerHTML = api.render(source);
      var root = template.content;
      root.querySelectorAll("img, video, audio, iframe, style, script").forEach(function (n) { n.remove(); });
      root.querySelectorAll("p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,tr,br").forEach(function (n) {
        n.after(document.createTextNode("\n"));
      });
      return root.textContent.trim();
    }

    function cancelSpeech() {
      if (busy) return speech.stop().catch(function () {});
      return Promise.resolve();
    }
    resetReader();
    reader.addEventListener("click", async function () {
      if (vault() || listening || !speech) return;
      if (busy) { await cancelSpeech(); return; }
      var selected = body.selectionStart !== body.selectionEnd;
      var content = spokenText(selected);
      if (!content) { report("正文里没有可朗读的文字"); return; }
      var provider = prefs.provider;
      var limit = provider === "minimax" ? 500 : 30000;
      if (content.length > limit) { report("请选中不超过 " + limit + " 字的一段再朗读"); return; }
      if (provider === "minimax" && !window.confirm("把" + (selected ? "选中文字" : "整篇正文") + "（" + content.length + " 字）发送到 MiniMax 朗读？订阅 Key 使用订阅额度；普通 API Key 可能按量扣费。")) return;
      busy = true;
      reader.textContent = "停止";
      reader.setAttribute("aria-pressed", "true");
      try {
        await speech.speak({ text: content, provider: provider, lang: prefs.lang, voiceId: prefs.voiceId, cloudConsent: provider === "minimax" });
      } catch (e) {
        report(e && e.message ? e.message : "朗读失败，请检查语音设置");
      } finally { busy = false; resetReader(); }
    });
    window.addEventListener("pagehide", cancelSpeech);

    var menu = document.createElement("button");
    menu.className = "mrow";
    menu.type = "button";
    menu.innerHTML = '语音设置<small>听写与朗读</small><span class="go">›</span>';
    menu.id = "voice-settings";
    slot.appendChild(menu);
    var sheet = document.createElement("section");
    sheet.id = "sheet-voice";
    sheet.className = "sheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-labelledby", "voice-title");
    sheet.innerHTML =
      '<div class="sheet-h"><span id="voice-title">语音设置</span><button class="x" type="button" data-close aria-label="关闭">×</button></div>' +
      '<div class="sheet-b"><p class="note">听写由手机的语音服务处理，是否联网取决于该服务。私密库不启用语音。</p>' +
      '<div class="fld"><label class="lbl" for="voice-lang">语言</label><select class="inp" id="voice-lang"><option value="zh-CN">中文</option><option value="en-US">英文</option><option value="ja-JP">日文</option></select></div>' +
      '<div class="fld"><label class="lbl" for="voice-provider">朗读来源</label><select class="inp" id="voice-provider"><option value="system">安卓系统朗读</option><option value="minimax">MiniMax</option></select></div>' +
      '<div id="voice-cloud" hidden><div class="fld"><label class="lbl" for="voice-region">MiniMax 账户区域</label><select class="inp" id="voice-region"><option value="cn">中国站</option><option value="global">国际站</option></select></div>' +
      '<div class="fld"><label class="lbl" for="voice-key">MiniMax 订阅 Key</label><input class="inp mono" type="password" id="voice-key" autocomplete="off" spellcheck="false" placeholder="留空保留已保存的 Key"></div>' +
      '<div class="fld"><label class="lbl" for="voice-id">音色 ID <small>留空用默认音色</small></label><input class="inp mono" type="text" id="voice-id" autocomplete="off" autocapitalize="none" spellcheck="false"></div>' +
      '<p class="note">请填 MiniMax「套餐详情」里的订阅 Key。普通 API Key 不走订阅，可能按量扣费。Key 只加密保存在本机；单次最多 500 字，朗读前会询问是否发送本段文字。保存设置不会发起 API 请求。</p>' +
      '<button class="pbtn compact block" type="button" id="voice-clear">删除已保存的 Key</button></div>' +
      '<button class="pbtn primary compact block" type="button" id="voice-save">保存</button><p class="note" id="voice-msg" role="status"></p></div>';
    document.body.appendChild(sheet);
    sheet.querySelector("[data-close]").addEventListener("click", function () { $("#scrim").click(); });
    var lang = $("#voice-lang"), providerField = $("#voice-provider"), cloud = $("#voice-cloud");
    var key = $("#voice-key"), region = $("#voice-region"), voice = $("#voice-id");
    var msg = $("#voice-msg"), save = $("#voice-save"), clear = $("#voice-clear");
    var status = { configured: false, region: "cn" };
    function selectedProvider() { cloud.hidden = providerField.value !== "minimax"; }
    function buttons(disabled) { save.disabled = clear.disabled = disabled; }
    providerField.disabled = !speech;
    providerField.addEventListener("change", selectedProvider);
    new MutationObserver(function () {
      if (!sheet.classList.contains("is-open")) key.value = "";
    }).observe(sheet, { attributes: true, attributeFilter: ["class"] });
    menu.addEventListener("click", async function () {
      if (vault()) return;
      key.value = "";
      lang.value = prefs.lang;
      providerField.value = prefs.provider;
      voice.value = prefs.voiceId;
      selectedProvider();
      msg.textContent = "";
      api.showSheet("voice");
      buttons(true);
      try {
        if (speech) status = await speech.status();
        region.value = status.region || "cn";
        if (prefs.provider === "minimax") msg.textContent = status.configured ? "已保存 API Key" : "未配置 API Key";
      } catch (_) { msg.textContent = "无法读取语音配置"; }
      finally { buttons(false); }
    });
    save.addEventListener("click", async function () {
      if (save.disabled || vault()) return;
      var next = { provider: providerField.value, lang: lang.value,
        voiceId: providerField.value === "minimax" ? voice.value.trim() : prefs.voiceId };
      buttons(true);
      try {
        if (next.provider === "minimax") {
          if (key.value.trim()) status = await speech.configure({ apiKey: key.value.trim(), region: region.value });
          else if (!status.configured || status.region !== region.value) {
            msg.textContent = "请填入所选区域的 MiniMax 订阅 Key";
            return;
          }
        }
        localStorage.setItem(prefKey, JSON.stringify(next));
        prefs = next;
        key.value = "";
        msg.textContent = "已保存";
      } catch (_) { msg.textContent = "保存失败，请检查语音配置"; }
      finally { buttons(false); }
    });
    clear.addEventListener("click", async function () {
      if (clear.disabled || !speech || vault()) return;
      buttons(true);
      try {
        status = await speech.clear();
        var next = Object.assign({}, prefs, { provider: "system" });
        localStorage.setItem(prefKey, JSON.stringify(next));
        prefs = next;
        key.value = "";
        providerField.value = "system";
        selectedProvider();
        msg.textContent = "已删除 Key，改用安卓系统朗读";
      } catch (_) { msg.textContent = "删除失败，请重试"; }
      finally { buttons(false); }
    });
  };
})();
