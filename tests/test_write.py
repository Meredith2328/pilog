#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Regression checks for the mobile writer (tools/write.html served at /write):
autosave/restore, preview rendering, drafts, and that exported front matter is
read back correctly by pilog's own parser."""

from __future__ import annotations

import base64
import functools
import http.server
import json
import pathlib
import shutil
import sys
import threading

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
TMP = ROOT / ".write_tmp"
WRITE_DIR = ROOT / "apps" / "write"

from util import block_external  # noqa: E402

from generator import server as serve  # noqa: E402
from generator.content import split_front_matter  # noqa: E402
from generator.writer_bundle import bundle_writer_html, ship_writer  # noqa: E402

PORT = 8197
srv = serve.ThreadingHTTPServer(("127.0.0.1", PORT), serve.Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()

from playwright.sync_api import sync_playwright  # noqa: E402

ok = True


def check(name, cond, detail=""):
    global ok
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + ("" if cond else f" — {detail}"))
    ok = ok and cond


BODY = """## 小标题

一段 **加粗**、`code` 与 [链接](https://example.com)，还有 [[pilog-blog|站内]]。
- 列表一
  - 两空格（pilog 不嵌套）
- 列表二
    - 四空格嵌套
- [x] 完成

> [!tip] 提示标题
> 提示内容

```python
print("hi")
```

| a | b |
| --- | --- |
| 1 | 2 |

![封面](assets/cover-pixel.png)
"""

TRICKY = ["标题: 带冒号", "#井号开头", "true", "2026-01-01", '引号 "内" 容', "- 横线开头", "普通标题"]

FAKE_TOKEN = "github_pat_FAKE0000TEST0000ONLY0000xyzw"
REPO = "/repos/Meredith2328/pilog"

# In-page stand-in for api.github.com: replaces window.fetch before the page
# script runs, keeps branches/files/PRs in memory and records every call.
GH_MOCK = r"""
(() => {
  const real = window.fetch.bind(window);
  const S = window.__gh = { calls: [], fail: JSON.parse(sessionStorage.getItem("__ghfail") || "[]"), offline: false, n: 0, pulls: [], truncate: false,
    repo: { full_name: "Meredith2328/pilog", permissions: { admin: true, push: true, pull: true } },
    refs: { pilog: "base000" }, files: JSON.parse(sessionStorage.getItem("__ghfiles") || "{}") };
  const out = (status, body) => Promise.resolve(new Response(body == null ? "" : JSON.stringify(body),
    { status, headers: { "Content-Type": "application/json" } }));
  window.fetch = function (url, init) {
    url = String(url);
    if (!url.startsWith("https://api.github.com/")) return real(url, init);
    init = init || {};
    const u = new URL(url), method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    S.calls.push({ method, path: decodeURIComponent(u.pathname), query: Object.fromEntries(u.searchParams),
      auth: (init.headers || {}).Authorization || "", credentials: init.credentials, body });
    if (S.offline) return Promise.reject(new TypeError("Failed to fetch"));
    const sig = method + " " + decodeURIComponent(u.pathname), anon = !(init.headers || {}).Authorization;
    const f = S.fail.find(x => sig.startsWith(x.sig) && (!x.anon || anon));
    if (f) return out(f.status, { message: f.message });
    const pre = "/repos/Meredith2328/pilog";
    if (!u.pathname.startsWith(pre)) return out(404, { message: "Not Found" });
    const p = decodeURIComponent(u.pathname.slice(pre.length));
    if (p === "" && method === "GET") return out(200, S.repo);
    if (p.startsWith("/git/ref/heads/") && method === "GET") {
      const b = p.slice(15);
      return b in S.refs ? out(200, { ref: "refs/heads/" + b, object: { sha: S.refs[b] } }) : out(404, { message: "Not Found" });
    }
    if (p.startsWith("/git/trees/") && method === "GET") {
      const id = p.slice(11), [head, sub] = id.split(":"), expr = head in S.refs && sub != null;
      const pre = head in S.refs ? (sub ? sub + "/" : "") : head === "tree" ? sub + "/" : null;
      if (pre === null) return out(404, { message: "Not Found" });
      const ref = head in S.refs ? head : "pilog", tree = [], dirs = new Set();
      for (const k of Object.keys(S.files)) {
        if (!k.startsWith(ref + "|") || !k.slice(ref.length + 1).startsWith(pre)) continue;
        const rel = k.slice(ref.length + 1 + pre.length), segs = rel.split("/");
        for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join("/"));
        tree.push({ path: rel, type: "blob", sha: S.files[k].sha });
      }
      dirs.forEach(d => tree.push({ path: d, type: "tree", sha: "tree:" + pre + d }));
      const cut = expr && S.truncate;
      return out(200, { sha: id, truncated: cut, tree: cut ? tree.slice(0, 1) : tree });
    }
    if (p === "/git/refs" && method === "POST") {
      const b = body.ref.replace("refs/heads/", "");
      if (b in S.refs) return out(422, { message: "Reference already exists" });
      S.refs[b] = body.sha;
      for (const k of Object.keys(S.files)) if (k.startsWith("pilog|")) S.files[b + k.slice(5)] = S.files[k];
      return out(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (p.startsWith("/contents/")) {
      const path = p.slice(10), ref = u.searchParams.get("ref") || (body && body.branch), k = ref + "|" + path, ex = S.files[k];
      if (method === "GET" && ex) return out(200, { type: "file", path, sha: ex.sha, content: ex.content.replace(/(.{60})/g, "$1\n") });
      if (method === "GET") {
        const dir = ref + "|" + path + "/", kids = {};
        for (const k of Object.keys(S.files)) if (k.startsWith(dir)) {
          const rest = k.slice(dir.length);
          kids[rest.split("/")[0]] = rest.includes("/") ? "dir" : "file";
        }
        const names = Object.keys(kids);
        return names.length ? out(200, names.map(n => ({ name: n, path: path + "/" + n, type: kids[n], sha: "tree:" + path + "/" + n })))
          : out(404, { message: "Not Found" });
      }
      if (method === "PUT") {
        if (!(body.branch in S.refs)) return out(404, { message: "Branch not found" });
        if (ex && !body.sha) return out(422, { message: "\"sha\" wasn't supplied." });
        if (ex && body.sha !== ex.sha) return out(409, { message: "does not match" });
        const sha = "blob" + (++S.n);
        S.files[k] = { content: body.content, sha };
        return out(ex ? 200 : 201, { content: { path, sha } });
      }
    }
    if (p === "/pulls" && method === "GET") {
      const q = u.searchParams;
      return out(200, S.pulls.filter(x => x.state === "open" && q.get("head") === "Meredith2328:" + x.head && q.get("base") === x.base));
    }
    if (p === "/pulls" && method === "POST") {
      const pr = { number: 10 + S.pulls.length, state: "open", head: body.head, base: body.base, title: body.title, body: body.body };
      pr.html_url = "https://github.com/Meredith2328/pilog/pull/" + pr.number;
      S.pulls.push(pr);
      return out(201, pr);
    }
    return out(404, { message: "Not Found (mock)" });
  };
})();
"""


def gh(pg, expr="S"):
    return pg.evaluate(f"(() => {{ const S = window.__gh; return {expr}; }})()")


def publish_checks(b) -> None:
    ctx = b.new_context(viewport={"width": 412, "height": 860}, is_mobile=True, has_touch=True)
    ctx.add_init_script(GH_MOCK)
    pg = ctx.new_page()
    block_external(pg)
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(f"http://127.0.0.1:{PORT}/write/", wait_until="domcontentloaded")
    pg.wait_for_function("!!window.__pilogWrite")

    pg.fill("#f-title", "手机开 PR")
    pg.fill("#f-body", "## 你好\n\n从手机发布的一篇测试文章，正文足够长。\n")
    pg.click(".tab[data-view=meta]")
    pg.fill("#f-slug", "phone-pr-demo")
    pg.fill("#tag-in", "工具，手机")
    pg.click(".tab[data-view=write]")
    pg.wait_for_timeout(500)

    # ---- default opt-in isolation: drafts default to blogPublish=false ----
    check("default opt-in: new draft starts with blogPublish=false",
          pg.evaluate("window.__pilogWrite.current().blogPublish === false")
          and pg.get_attribute("#btn-stage-blog", "aria-pressed") == "false")
    r_unstaged = pg.evaluate("window.__pilogWrite.publish()")
    check("publish: unstaged draft refused with 0 GitHub requests",
          r_unstaged["reason"] == "unstaged" and gh(pg, "S.calls.length") == 0, repr(r_unstaged))

    # Stage draft via write chip, open deliver -> publish diff review -> locked without token
    pg.click("#btn-stage-blog")
    check("stage chip sets blogPublish=true",
          pg.evaluate("window.__pilogWrite.current().blogPublish === true")
          and pg.get_attribute("#btn-stage-blog", "aria-pressed") == "true")
    pg.click(".cta")
    pg.click("#btn-open-publish")
    pg.wait_for_selector("#sheet-publish.is-open")
    pg.wait_for_selector("#pub-diff-list .diff-card")
    locked = pg.evaluate("""() => ({ dis: document.querySelector('#btn-publish').disabled,
        badge: document.querySelector('#pub-badge').textContent, lock: !document.querySelector('#pub-lock').hidden,
        row: document.querySelector('#tok-row-t').textContent })""")
    check("publish: locked without token", locked["dis"] and locked["badge"] == "LOCKED" and locked["lock"]
          and "未设置" in locked["row"], repr(locked))
    pg.evaluate("window.__gh.calls = []")
    r = pg.evaluate("window.__pilogWrite.publish()")
    check("publish: no token → no GitHub request", r["reason"] == "locked" and gh(pg, "S.calls.length") == 0, repr(r))

    # ---- assembly / validation ----
    plan = pg.evaluate("window.__pilogWrite.plan()")
    date = pg.evaluate("window.__pilogWrite.current().date")
    fm, body = split_front_matter(plan["file"])
    check("plan: path / branch / file (and blogPublish never written to YAML)",
          plan["path"] == "blogs/posts/toy/phone-pr-demo.md" and plan["branch"] == f"write/{date}-phone-pr-demo"
          and plan["file"] == pg.evaluate("window.__pilogWrite.build()") and fm.get("title") == "手机开 PR"
          and fm.get("tags") == ["工具", "手机"] and "blogPublish" not in fm
          and body.lstrip().startswith("## 你好") and not plan["errors"], repr(plan)[:400])
    check("plan: Chinese PR title/body", plan["prTitle"] == "新文章：手机开 PR" and "`blogs/posts/toy/phone-pr-demo.md`" in plan["prBody"]
          and "手动合并" in plan["prBody"], plan["prTitle"])
    bad = pg.evaluate("""() => { const w = window.__pilogWrite, d = w.current(), keep = Object.assign({}, d), out = {};
        d.category = "../../.github/workflows"; out.dots = w.plan().errors.length;
        Object.assign(d, keep); d.body = "  "; out.empty = w.plan().errors.length;
        Object.assign(d, keep); d.extra = "x: 1\\n---"; out.fence = w.plan().errors.length;
        Object.assign(d, keep); d.title = "中文标题 带空格"; d.slug = "中文"; out.branch = w.plan().branch;
        Object.assign(d, keep); return out; }""")
    check("plan: rejects unsafe path / empty body / stray ---",
          bad["dots"] > 0 and bad["empty"] > 0 and bad["fence"] > 0, repr(bad))
    check("plan: branch name stays ASCII", bad["branch"].startswith(f"write/{date}-post-") and bad["branch"].isascii(), bad["branch"])
    gh(pg, "S.calls = []")
    r = pg.evaluate("""() => { const d = window.__pilogWrite.current(), keep = d.body; d.body = "";
        return window.__pilogWrite.publish().then(x => { d.body = keep; return x; }); }""")
    check("publish: invalid draft stops before any request", r["reason"] == "invalid" and gh(pg, "S.calls.length") == 0, repr(r))

    # ---- token settings in unified #sheet-connectors (session only by default) ----
    pg.click("#tok-row [data-open=connectors]")
    pg.wait_for_selector("#sheet-connectors.is-open")
    pg.fill("#tok-in", FAKE_TOKEN)
    pg.click("#btn-tok-save")
    pg.wait_for_selector("#tok-msg .note.ok")
    st = pg.evaluate("""() => ({ s: sessionStorage.getItem('pilog.write.ghToken'), l: localStorage.getItem('pilog.write.ghToken'),
        shown: document.querySelector('#sheet-connectors').innerText, input: document.querySelector('#tok-in').value })""")
    check("token: saved to sessionStorage only, masked in UI",
          st["s"] == FAKE_TOKEN and st["l"] is None and FAKE_TOKEN not in st["shown"] and "github_pat_…xyzw" in st["shown"]
          and st["input"] == "", repr({k: v for k, v in st.items() if k != "shown"}))
    first = gh(pg, "S.calls[0]")
    check("token: verified with one GET to the repo", first["method"] == "GET" and first["path"] == REPO
          and first["auth"] == "Bearer " + FAKE_TOKEN and first["credentials"] == "omit", repr(first))
    pg.check("#tok-remember", force=True)
    pg.click("#btn-tok-save")
    pg.wait_for_selector("#tok-msg .note.ok")
    st = pg.evaluate("[sessionStorage.getItem('pilog.write.ghToken'), localStorage.getItem('pilog.write.ghToken')]")
    check("token: 'remember' moves it to localStorage", st == [None, FAKE_TOKEN], repr(st))
    pg.click("#sheet-connectors [data-close]")
    pg.wait_for_timeout(250)

    # ---- happy path + Unified Diff confirmation + unchecked draft isolation ----
    # Create a second draft that stays UNCHECKED (private local note)
    pg.click("#btn-drafts")
    pg.click("#btn-new")
    pg.fill("#f-title", "仅本地隐私备忘")
    pg.fill("#f-body", "这条不会勾选待发博客，绝对不会出现在 PR 中。\n")
    pg.click(".tab[data-view=meta]")
    pg.fill("#f-slug", "private-unchecked-note")
    pg.click(".tab[data-view=write]")
    pg.wait_for_timeout(300)
    # Re-open primary draft ("手机开 PR") and open publish diff confirmation
    pg.click("#btn-drafts")
    pg.click('#draft-list .drow:has-text("手机开 PR") [data-act="open"]')
    pg.click(".cta")
    pg.wait_for_selector("#sheet-export.is-open")
    pg.click("#btn-open-publish")
    pg.wait_for_selector("#sheet-publish.is-open")
    pg.wait_for_selector("#pub-diff-list .diff-card .diff-add")
    wait_js(pg, "!document.querySelector('#btn-publish').disabled")
    diff_html = pg.inner_text("#pub-diff-list")
    check("diff review: shows Unified Diff for checked draft and excludes unchecked draft",
          "phone-pr-demo.md" in diff_html and "NEW" in diff_html and "+title: 手机开 PR" in diff_html
          and "private-unchecked-note" not in diff_html, diff_html[:300])

    pg.evaluate("window.__gh.calls = []")
    check("publish: unlocked with token and diff reviewed", pg.evaluate("!document.querySelector('#btn-publish').disabled"))
    pg.click("#btn-publish")
    pg.wait_for_selector("#pub-out .pub-box.is-ok")
    calls = gh(pg, "S.calls")
    sig = [(c["method"], c["path"].replace(REPO, "")) for c in calls]
    br = plan["branch"]
    want = [("GET", ""), ("GET", "/contents/" + plan["path"]), ("GET", "/git/ref/heads/" + br), ("GET", "/git/ref/heads/pilog"),
            ("POST", "/git/refs"), ("GET", "/contents/" + plan["path"]), ("PUT", "/contents/" + plan["path"]),
            ("GET", "/pulls"), ("POST", "/pulls")]
    check("publish: branch → file → PR call sequence (uploads ONLY checked draft)", sig == want, repr(sig))
    check("publish: unchecked draft was never uploaded",
          not any("private-unchecked-note" in c["path"] for c in calls), repr([c["path"] for c in calls]))
    check("publish: every call is to Meredith2328/pilog with the device token",
          all(c["path"].startswith(REPO) and c["auth"] == "Bearer " + FAKE_TOKEN and c["credentials"] == "omit" for c in calls))
    check("publish: never merges or pushes pilog directly",
          not any("/merge" in c["path"] or (c["body"] or {}).get("branch") == "pilog" for c in calls)
          and gh(pg, "S.refs.pilog") == "base000")
    put = next(c for c in calls if c["method"] == "PUT")
    post_ref = next(c for c in calls if c["path"].endswith("/git/refs"))
    check("publish: branch created from latest pilog", post_ref["body"] == {"ref": "refs/heads/" + br, "sha": "base000"}, repr(post_ref["body"]))
    check("publish: file content is the assembled markdown",
          put["body"]["branch"] == br and "sha" not in put["body"]
          and base64.b64decode(put["body"]["content"]).decode("utf-8") == plan["file"], repr(put["body"])[:200])
    pr = gh(pg, "S.pulls[0]")
    check("publish: PR into pilog with Chinese title", pr["base"] == "pilog" and pr["head"] == br and pr["title"] == "新文章：手机开 PR"
          and "手动合并" in pr["body"], repr(pr)[:300])
    shown = pg.evaluate("[document.querySelector('#pub-url').href, document.querySelector('#pub-out').innerText]")
    check("publish: shows PR URL + copy/open", shown[0] == pr["html_url"] and "复制链接" in shown[1] and "打开 PR" in shown[1], repr(shown))
    saved = pg.evaluate("window.__pilogWrite.current().pub")
    check("publish: PR remembered on the draft and blogPublish reset to false",
          saved and saved["number"] == pr["number"] and saved["branch"] == br
          and pg.evaluate("window.__pilogWrite.current().blogPublish === false"), repr(saved))
    blob = pg.evaluate("JSON.stringify(Object.keys(localStorage).filter(k => k !== 'pilog.write.ghToken').map(k => localStorage.getItem(k)))")
    check("publish: token not stored with drafts / prefs", FAKE_TOKEN not in blob and FAKE_TOKEN not in pg.evaluate("window.__pilogWrite.build()"))

    # ---- republish: branch exists → offer update / new ----
    pg.click("#sheet-publish [data-close]")
    pg.wait_for_timeout(250)
    pg.fill("#f-body", "## 你好\n\n改过的正文，足够长的一句话。\n")
    pg.click("#btn-stage-blog")
    pg.wait_for_timeout(300)
    pg.click(".cta")
    pg.click("#btn-open-publish")
    pg.wait_for_selector("#pub-diff-list .diff-card")
    wait_js(pg, "!document.querySelector('#btn-publish').disabled")
    pg.evaluate("window.__gh.calls = []")
    pg.click("#btn-publish")
    pg.wait_for_selector("#pub-out .pub-box.is-warn [data-pub=update]")
    check("republish: asks before touching an existing branch", not any(c["method"] != "GET" for c in gh(pg, "S.calls")))
    pg.click("#pub-out [data-pub=update]")
    pg.wait_for_selector("#pub-out .pub-box.is-ok")
    calls = gh(pg, "S.calls")
    put = [c for c in calls if c["method"] == "PUT"]
    check("republish/update: commits on same branch with sha, reuses PR",
          len(put) == 1 and put[0]["body"]["branch"] == br and put[0]["body"].get("sha")
          and gh(pg, "S.pulls.length") == 1 and "已更新" in pg.inner_text("#pub-out .h")
          and not any(c["method"] == "POST" for c in calls), repr([(c["method"], c["path"]) for c in calls]))
    pg.evaluate("window.__pilogWrite.stage(true)")
    wait_js(pg, "!document.querySelector('#btn-publish').disabled")
    pg.click("#btn-publish")
    pg.wait_for_selector("#pub-out [data-pub=new]")
    pg.click("#pub-out [data-pub=new]")
    pg.wait_for_selector("#pub-out .pub-box.is-ok")
    check("republish/new: opens a second PR on a fresh branch",
          gh(pg, "S.pulls.length") == 2 and gh(pg, "S.pulls[1].head") == br + "-2", repr(gh(pg, "S.pulls.map(p => p.head)")))

    # ---- file already on pilog (another draft) → overwrite as update ----
    pg.evaluate("""() => { const S = window.__gh; S.files['pilog|blogs/posts/toy/existing.md'] = { content: btoa('old'), sha: 'old1' }; }""")
    pg.click("#sheet-publish [data-close]")
    pg.click("#btn-drafts")
    pg.click("#btn-new")
    pg.fill("#f-title", "已有文章")
    pg.fill("#f-body", "新的正文内容，覆盖旧版本。\n")
    pg.click(".tab[data-view=meta]")
    pg.fill("#f-slug", "existing")
    pg.click(".tab[data-view=write]")
    pg.click("#btn-stage-blog")
    pg.wait_for_timeout(300)
    pg.click(".cta")
    pg.click("#btn-open-publish")
    pg.wait_for_selector("#pub-diff-list .diff-card")
    wait_js(pg, "!document.querySelector('#btn-publish').disabled")
    pg.click("#btn-publish")
    pg.wait_for_selector("#pub-out [data-pub=overwrite]")
    check("existing file: warns before overwriting", "已经有" in pg.inner_text("#pub-out") and gh(pg, "S.pulls.length") == 2)
    pg.click("#pub-out [data-pub=overwrite]")
    pg.wait_for_selector("#pub-out .pub-box.is-ok")
    last = gh(pg, "S.pulls[S.pulls.length - 1]")
    put = gh(pg, "S.calls.filter(c => c.method === 'PUT').pop()")
    check("existing file: PR titled as update, PUT carries sha", last["title"] == "更新文章：已有文章"
          and put["body"]["sha"] == "old1", repr((last["title"], put["body"].get("sha"))))

    # ---- failure paths ----
    cases = [0]

    def fail_case(name, setup, expect_text, locks):
        cases[0] += 1
        pg.evaluate("() => { window.__pilogWrite.stage(true); const S = window.__gh; S.fail = []; S.offline = false; S.calls = []; }")
        pg.evaluate(setup)
        r = pg.evaluate(f"window.__pilogWrite.publish({{ branch: 'write/fail-{cases[0]}', overwrite: true }})")
        row = pg.get_attribute("#tok-row", "class")
        text = pg.inner_text("#pub-out")
        dis = pg.evaluate("document.querySelector('#btn-publish').disabled")
        check(f"error: {name}", r["ok"] is False and expect_text in text and dis == locks
              and ("is-bad" in row) == locks, repr((r, text[:160], dis, row)))
        pg.evaluate("() => { const S = window.__gh; S.fail = []; S.offline = false; S.repo.permissions.push = true; }")
        if locks:  # re-saving the token clears the lock
            pg.click("#tok-row [data-open=connectors]")
            pg.wait_for_selector("#sheet-connectors.is-open")
            pg.click("#btn-tok-save")
            pg.wait_for_selector("#tok-msg .note.ok")
            pg.click("#sheet-connectors [data-close]")
            pg.wait_for_timeout(250)
            pg.click(".cta")
            pg.click("#btn-open-publish")
            pg.wait_for_selector("#sheet-publish.is-open")

    fail_case("401 locks publish", "window.__gh.fail = [{ sig: 'GET " + REPO + "', status: 401, message: 'Bad credentials' }]",
              "401", True)
    fail_case("403 missing permission locks publish",
              "window.__gh.fail = [{ sig: 'PUT', status: 403, message: 'Resource not accessible by personal access token' }]",
              "Pull requests", True)
    fail_case("account without push is refused", "window.__gh.repo.permissions.push = false", "没有写权限", True)
    fail_case("404 repo not granted", "window.__gh.fail = [{ sig: 'GET " + REPO + "', status: 404, message: 'Not Found' }]",
              "404", True)
    fail_case("rate limit keeps token usable", "window.__gh.fail = [{ sig: 'POST " + REPO + "/pulls', status: 403, message: 'API rate limit exceeded' }]",
              "速率限制", False)
    fail_case("network failure", "window.__gh.offline = true", "网络不可用", False)
    ctx.set_offline(True)
    pg.evaluate("window.__gh.calls = []; window.__pilogWrite.stage(true);")
    r = pg.evaluate("window.__pilogWrite.publish()")
    check("error: browser offline → no request, draft kept", r["ok"] is False and gh(pg, "S.calls.length") == 0
          and "网络不可用" in pg.inner_text("#pub-out"), repr(r))
    ctx.set_offline(False)

    pg.click("#sheet-publish [data-close]")
    pg.click("#btn-drafts")
    pg.click("#d-menu")
    pg.click("#d-menu-pop [data-open=more]")
    pg.click("#sheet-more [data-open=connectors]")
    pg.click("#btn-tok-clear")
    st = pg.evaluate("[sessionStorage.getItem('pilog.write.ghToken'), localStorage.getItem('pilog.write.ghToken')]")
    check("token: clear removes it everywhere", st == [None, None], repr(st))
    check("publish page: no page errors", not errs, "; ".join(errs))
    ctx.close()


LIVE_PATH = "blogs/posts/toy/10pi.md"


def wait_js(pg, expr: str, timeout_ms: int = 5000) -> None:
    """wait_for_function polls via eval, which the writer's CSP forbids."""
    for _ in range(timeout_ms // 50):
        if pg.evaluate(expr):
            return
        pg.wait_for_timeout(50)
    raise AssertionError("timed out waiting for: " + expr)


def b64(text: str) -> str:
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def build_checks() -> pathlib.Path:
    """Build the real site into TMP and check what GitHub Pages will serve."""
    import re

    from generator import build

    site = TMP / "site"
    build.build_site(config_path=ROOT / "config.json", out_dir=str(site))
    bundled = bundle_writer_html(ROOT)
    check("build: writer shipped at /write/ and /tools/write.html",
          (site / "write/index.html").is_file()
          and (site / "write/js/main.js").is_file()
          and (site / "tools/write.html").read_text(encoding="utf-8") == bundled)
    check("build: writer pages stay out of the sitemap",
          "write" not in (site / "sitemap.xml").read_text(encoding="utf-8").replace("overwrite", ""))
    for page, want in (("index.html", "write/index.html"), ("posts/toy/10pi.html", "../../write/index.html")):
        html = (site / page).read_text(encoding="utf-8")
        nav = re.search(r'<nav class="site-nav".*?</nav>', html, re.S)
        check(f"build: nav links to the writer ({page})",
              bool(nav) and f'href="{want}">写作</a>' in nav.group(0), nav and nav.group(0)[-400:])
    post = (site / "posts/toy/10pi.html").read_text(encoding="utf-8")
    check("build: post page has an edit link into the writer",
          'class="post-edit" href="../../write/index.html?path=blogs/posts/toy/10pi.md"' in post,
          re.search(r'<a class="post-edit"[^>]*>', post))
    alt = TMP / "alt"
    ship_writer(ROOT, alt, "/sub")
    check("build: base_path rewrites the writer's root-absolute css",
          'href="/sub/css/fonts.css"' in (alt / "write/index.html").read_text(encoding="utf-8")
          and 'href="/sub/css/fonts.css"' in (alt / "tools/write.html").read_text(encoding="utf-8"))
    return site


def round_trip_checks(pg) -> None:
    files = [(p.relative_to(ROOT).as_posix(), p.read_text(encoding="utf-8"))
             for p in sorted((ROOT / "blogs/posts").rglob("*.md"))]
    bad = pg.evaluate("""fs => { const w = window.__pilogWrite;
        return fs.filter(([p, t]) => { const d = w.fromRemote(t, p, 'x');
          return w.buildOf(d) !== t || w.pathOf(d) !== p; }).map(x => x[0]); }""", files)
    check(f"live: all {len(files)} repo posts rebuild byte-for-byte after load", not bad, repr(bad[:5]))

    src = (ROOT / LIVE_PATH).read_text(encoding="utf-8")
    head = src[: src.index("\n---\n", 4) + 5]
    out = pg.evaluate("""([p, t]) => { const w = window.__pilogWrite, d = w.fromRemote(t, p, 'x');
        d.body = d.body.replace(/\\s+$/, '') + '\\n\\n新增一段。';
        const body = w.buildOf(d); d.tags = d.tags.concat(['新标签']); return [body, w.buildOf(d)]; }""", [LIVE_PATH, src])
    check("live: body edit keeps original front matter bytes",
          out[0].startswith(head) and out[0].endswith("新增一段。\n") and out[0][len(head):].startswith(src[len(head):].rstrip()),
          out[0][:200])
    fm, _ = split_front_matter(out[1])
    orig, _ = split_front_matter(src)
    check("live: field edit regenerates front matter pilog can parse",
          fm.get("tags") == orig["tags"] + ["新标签"] and fm.get("title") == orig["title"]
          and fm.get("feature") == orig["feature"] and fm.get("published") is True, repr(fm))

    norm = pg.evaluate("""xs => xs.map(x => window.__pilogWrite.normPath(x))""", [
        "posts/toy/10pi.html", "https://meredith2328.github.io/posts/toy/10pi.html?x=1#top", "/blogs/posts/toy/10pi.md",
        "blogs%2Fposts%2Ftoy%2F10pi.md", "blogs/posts/../../.github/workflows/deploy.yml", "blogs/posts/toy/.x.md",
        "README.md", "blogs/posts//a.md", "blogs/assets/x.md", "blogs/posts/toy/10pi.txt"])
    check("live: ?path= accepts repo paths / post URLs, rejects anything else",
          norm[:4] == [LIVE_PATH] * 4 and norm[4:] == [""] * 6, repr(norm))


def live_edit_checks(b, base_url: str) -> None:
    src = (ROOT / LIVE_PATH).read_text(encoding="utf-8")
    orig, orig_body = split_front_matter(src)
    ctx = b.new_context(viewport={"width": 412, "height": 860}, is_mobile=True, has_touch=True)
    ctx.add_init_script(GH_MOCK)
    pg = ctx.new_page()
    block_external(pg)
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))

    def open_write(query=""):
        pg.goto(f"{base_url}/write/{query}", wait_until="domcontentloaded")
        pg.wait_for_function("!!window.__pilogWrite")

    def seed(content: str, sha: str):
        # sessionStorage copy survives the navigations below (the mock re-inits per page)
        pg.evaluate("([c, s]) => { const f = { content: c, sha: s }; window.__gh.files['pilog|" + LIVE_PATH + "'] = f;"
                    " sessionStorage.setItem('__ghfiles', JSON.stringify({ 'pilog|" + LIVE_PATH + "': f })); }",
                    [b64(content), sha])

    open_write()
    check("pages: built /write/ serves the writer", pg.title().startswith("pilog")
          and pg.get_attribute("#brand", "href") == "../", pg.title())
    round_trip_checks(pg)

    # ---- ?path= without a token: public read; if GitHub refuses it, ask for a token ----
    seed(src, "sha-v1")
    pg.evaluate("sessionStorage.setItem('__ghfail', JSON.stringify([{ sig: 'GET " + REPO + "/contents', status: 403,"
                " message: 'API rate limit exceeded for 127.0.0.1', anon: true }]))")
    open_write("?path=" + LIVE_PATH)
    wait_js(pg, "!!document.querySelector('#sheet-remote.is-open #rm-out .pub-box.is-warn')")
    first = gh(pg, "S.calls")
    check("live: without token reads anonymously; refused → asks for a token",
          "需要令牌" in pg.inner_text("#rm-out") and "速率限制" in pg.inner_text("#rm-out")
          and [(c["path"], c["auth"], c["credentials"]) for c in first] == [(f"{REPO}/contents/{LIVE_PATH}", "", "omit")],
          repr((pg.inner_text("#rm-out"), first)))
    check("live: ?path= is dropped from the address bar", "path=" not in pg.url, pg.url)
    pg.evaluate("sessionStorage.removeItem('__ghfail'); window.__gh.fail = []; window.__gh.calls = []")
    pg.click("#rm-out [data-rm=token]")
    pg.fill("#tok-in", FAKE_TOKEN)
    pg.click("#btn-tok-save")
    wait_js(pg, "window.__pilogWrite.current().src && !document.querySelector('.sheet.is-open')")
    d = pg.evaluate("window.__pilogWrite.current()")
    load = gh(pg, "S.calls.find(c => c.path.includes('/contents/'))")
    check("live: saving the token resumes the load via Contents API on pilog",
          load["method"] == "GET" and load["path"] == f"{REPO}/contents/{LIVE_PATH}" and load["query"] == {"ref": "pilog"}
          and load["auth"] == "Bearer " + FAKE_TOKEN and load["credentials"] == "omit", repr(load))
    check("live: loaded post fills the editor (default blogPublish=false)",
          d["title"] == orig["title"] and d["category"] == "toy" and d["slug"] == "10pi" and d["tags"] == orig["tags"]
          and d["blogPublish"] is False
          and pg.input_value("#f-body").strip() == orig_body.strip() and d["src"]["sha"] == "sha-v1"
          and pg.evaluate("document.querySelector('#app').dataset.view") == "write"
          and "线上" in pg.inner_text("#doc-path") and "信息" not in pg.inner_text("#doc-path"), json.dumps(d, ensure_ascii=False)[:300])
    pg.click("#doc-path")
    check("ui: clicking #doc-path still jumps to meta without 信息 › label",
          pg.evaluate("document.querySelector('#app').dataset.view") == "meta")
    pg.click(".tab[data-view=write]")
    check("live: unchanged load rebuilds the exact file", pg.evaluate("window.__pilogWrite.build()") == src)

    # ---- quick math toolbar buttons ($ and $$) ----
    pg.evaluate("""() => {
      document.getElementById('app').classList.add('is-fine');
      const b = document.getElementById('f-body');
      const v = b.value;
      b.focus();
      b.setSelectionRange(v.length, v.length);
    }""")
    pg.click("#fmt-keys [data-k=math]")
    check("toolbar: $ inserts inline math $x$", pg.input_value("#f-body").endswith("$x$"), pg.input_value("#f-body")[-20:])
    pg.evaluate("""() => {
      const b = document.getElementById('f-body');
      b.value = b.value.slice(0, -3);
      b.dispatchEvent(new Event('input', { bubbles: true }));
      b.setSelectionRange(b.value.length, b.value.length);
    }""")
    pg.click("#fmt-keys [data-k=mathblock]")
    check("toolbar: $$ inserts display math block", pg.input_value("#f-body").rstrip().endswith("$$\n\n$$"), repr(pg.input_value("#f-body")[-20:]))
    pg.evaluate("document.getElementById('app').classList.remove('is-fine')")
    pg.fill("#f-body", orig_body.rstrip() + "\n")

    # ---- edit in place → stage → diff review → PR updating the existing file ----
    pg.fill("#f-body", pg.input_value("#f-body").rstrip() + "\n\n手机上补的一段。\n")
    pg.click("#btn-stage-blog")
    pg.wait_for_timeout(500)
    pg.click(".cta")
    pg.click("#btn-open-publish")
    wait_js(pg, "document.querySelector('#sheet-publish').classList.contains('is-open')")
    wait_js(pg, "!!document.querySelector('#pub-diff-list .diff-card .diff-add')")
    wait_js(pg, "!document.querySelector('#btn-publish').disabled")
    check("live publish: Unified Diff highlights added paragraph before PR",
          "+手机上补的一段。" in pg.inner_text("#pub-diff-list"), pg.inner_text("#pub-diff-list")[:300])
    pg.evaluate("window.__gh.calls = []")
    pg.click("#btn-publish")
    wait_js(pg, "!!document.querySelector('#pub-out .pub-box.is-ok')")
    calls = gh(pg, "S.calls")
    sig = [(c["method"], c["path"].replace(REPO, "")) for c in calls]
    br = pg.evaluate("window.__pilogWrite.plan().branch")
    day = pg.evaluate("window.__pilogWrite.current().src.day")
    want = [("GET", ""), ("GET", "/contents/" + LIVE_PATH), ("GET", "/git/ref/heads/" + br), ("GET", "/git/ref/heads/pilog"),
            ("POST", "/git/refs"), ("GET", "/contents/" + LIVE_PATH), ("PUT", "/contents/" + LIVE_PATH),
            ("GET", "/pulls"), ("POST", "/pulls")]
    check("live publish: no overwrite prompt, straight to branch → PR", sig == want and br == f"write/{day}-edit-10pi", repr((br, sig)))
    put = next(c for c in calls if c["method"] == "PUT")
    sent = base64.b64decode(put["body"]["content"]).decode("utf-8")
    head = src[: src.index("\n---\n", 4) + 5]
    check("live publish: commits on write/ branch with the pilog blob sha",
          put["body"]["branch"] == br and put["body"]["sha"] == "sha-v1", repr(put["body"])[:200])
    check("live publish: diff is just the edit", sent == src.rstrip("\n") + "\n\n手机上补的一段。\n" and sent.startswith(head), sent[-120:])
    pr = gh(pg, "S.pulls[S.pulls.length - 1]")
    check("live publish: PR into pilog titled as update, says manual merge",
          pr["base"] == "pilog" and pr["head"] == br and pr["title"] == "更新文章：" + orig["title"]
          and "修改已有文章" in pr["body"] and "手动合并" in pr["body"] and "sha-v1" in pr["body"], repr(pr)[:300])
    check("live publish: never merges, pilog untouched",
          not any("/merge" in c["path"] or (c["body"] or {}).get("branch") == "pilog" for c in calls)
          and gh(pg, "S.refs.pilog") == "base000" and gh(pg, "S.files['pilog|" + LIVE_PATH + "'].sha") == "sha-v1")

    # ---- pilog moved on after load → warn before replacing it ----
    newer = src.replace("顾名思义", "（别人改过）顾名思义", 1)
    seed(newer, "sha-v2")
    pg.evaluate("window.__pilogWrite.stage(true)")
    r = pg.evaluate("window.__pilogWrite.publish()")
    check("live publish: stale base is flagged before any write",
          r["reason"] == "stale" and "线上版本已变" in pg.inner_text("#pub-out")
          and pg.locator("#pub-out [data-pub=reload]").count() == 1, repr(r))
    pg.click("#pub-out [data-pub=overwrite]")
    wait_js(pg, "!!document.querySelector('#pub-out [data-pub=update]')")
    pg.click("#pub-out [data-pub=update]")
    wait_js(pg, "!!document.querySelector('#pub-out .pub-box.is-ok')")
    check("live publish: confirmed overwrite updates the same PR", gh(pg, "S.pulls.length") == 1, gh(pg, "S.pulls.length"))

    # ---- reopening ?path= with local edits and a newer pilog → ask ----
    n0 = pg.evaluate("JSON.parse(localStorage.getItem('pilog.write.index')).ids.length")
    open_write("?path=" + LIVE_PATH)
    wait_js(pg, "!!document.querySelector('#rm-out [data-rm=fresh]')")
    check("live: local edits + newer pilog → asks keep / load latest", "两边都有改动" in pg.inner_text("#rm-out"))
    pg.click("#rm-out [data-rm=fresh]")
    wait_js(pg, "window.__pilogWrite.current().src.sha === 'sha-v2'")
    n1 = pg.evaluate("JSON.parse(localStorage.getItem('pilog.write.index')).ids.length")
    check("live: latest loads as a separate draft, local edits kept",
          n1 == n0 + 1 and "（别人改过）" in pg.input_value("#f-body")
          and pg.evaluate("Object.keys(localStorage).filter(k => k.startsWith('pilog.write.d.'))"
                          ".map(k => localStorage.getItem(k)).some(v => v.includes('手机上补的一段'))"), (n0, n1))
    open_write("?path=" + LIVE_PATH)
    wait_js(pg, "!document.querySelector('.sheet.is-open') && window.__pilogWrite.current().src")
    check("live: reopening an untouched loaded post reuses its draft",
          pg.evaluate("JSON.parse(localStorage.getItem('pilog.write.index')).ids.length") == n1
          and pg.evaluate("window.__pilogWrite.current().src.sha") == "sha-v2")

    # ---- errors ----
    open_write("?path=blogs/posts/toy/nope.md")
    wait_js(pg, "!!document.querySelector('#rm-out .pub-box.is-err [data-rm=retry]')")
    check("live: missing file → 404 message with retry", "找不到" in pg.inner_text("#rm-out"), pg.inner_text("#rm-out"))
    pg.evaluate("window.__gh.calls = []")
    open_write("?path=../../.github/workflows/deploy.yml")
    wait_js(pg, "!!document.querySelector('#rm-out .pub-box.is-err')")
    check("live: unsafe ?path= refused without a request",
          "路径无效" in pg.inner_text("#rm-out") and gh(pg, "S.calls.length") == 0)
    pg.evaluate("window.__gh.fail = [{ sig: 'GET " + REPO + "/contents', status: 401, message: 'Bad credentials' }]")
    pg.evaluate("window.__pilogWrite.load(" + json.dumps(LIVE_PATH) + ")")
    wait_js(pg, "!!document.querySelector('#rm-out .pub-box.is-err [data-rm=token]')")
    check("live: 401 while loading locks the token", "401" in pg.inner_text("#rm-out")
          and "is-bad" in (pg.get_attribute("#tok-row", "class") or ""))

    # ---- in-app entry point: bad token → public catalog, public read ----
    cards = json.loads((TMP / "site" / "data" / "cards.json").read_text(encoding="utf-8"))
    pub_top = sorted({c["url"].split("/")[1] for c in cards if c["url"].count("/") >= 2}, key=str.lower)
    pub_toy = sorted(("f:" + c["url"].split("/")[-1][:-5] + ".md" for c in cards if c["url"].startswith("posts/toy/")), key=str.lower)
    extra = ["blogs/posts/toy/osu-lyrics.md", "blogs/posts/notes/ml/softmax.md", "blogs/posts/reference/career-advice-by-tao.md"]
    pg.evaluate("([m]) => { const f = window.__gh.files; for (const [p, c] of Object.entries(m)) f['pilog|' + p] = { content: c, sha: 'sha-' + p.split('/').pop() };"
                " for (const p of ['blogs/posts/toy/assets/x.png', 'blogs/posts/migrated/post-images/a.png', 'blogs/posts/toy/.draft.md', 'blogs/posts/toy/notes.txt'])"
                " f['pilog|' + p] = { content: '', sha: 'x' }; }",
                [{**{p: b64((ROOT / p).read_text(encoding="utf-8")) for p in extra},
                  "blogs/posts/toy/secret-wip.md": b64("---\ntitle: 还没写完\ndraft: true\n---\n\nWIP\n")}])
    site_reqs = []
    pg.on("request", lambda r: site_reqs.append((r.url, r.headers.get("authorization"))) if "api.github.com" not in r.url else None)

    def index_hits():
        return [u for u, _ in site_reqs if u.endswith("/data/cards.json")]

    def levels():
        return pg.evaluate("[...document.querySelectorAll('#pk select')].map(s => ({ v: s.value,"
                           " o: [...s.options].map(o => o.value).filter(Boolean), t: [...s.options].map(o => o.textContent), off: s.disabled }))")

    def api():
        return [c["path"].replace(REPO, "") + ("?" + "&".join(f"{k}={v}" for k, v in c["query"].items()) if c["query"] else "")
                for c in gh(pg, "S.calls")]

    def open_picker(n):
        pg.click("#btn-drafts")
        pg.click("#d-menu")
        pg.click("#d-menu-pop [data-open=remote]")
        wait_js(pg, f"document.querySelectorAll('#pk select').length === {n} && !document.querySelector('#pk select:disabled')")

    pg.evaluate("window.__gh.fail = []; window.__gh.calls = []")
    pg.click("#sheet-remote [data-close]")
    pg.wait_for_timeout(250)
    open_picker(2)
    lv = levels()
    check("picker (no usable token): lists the site's published posts, no GitHub request",
          "已发布" in pg.inner_text("#pk-src") and api() == [] and len(index_hits()) == 1
          and lv[0]["o"] == ["d:" + x for x in pub_top] and lv[1]["o"] == pub_toy
          and [x["v"] for x in lv] == ["d:toy", "f:10pi.md"], repr((lv, api(), index_hits())))
    check("picker: legacy manual URL paste input removed in favor of WYSIWYG site picker",
          pg.locator("#rm-adv").count() == 0 and pg.locator("#rm-in").count() == 0
          and pg.locator("#btn-open-site-pick").is_visible())

    # ---- WYSIWYG Pilog site picker + live draft reflection ----
    pg.click("#btn-open-site-pick")
    wait_js(pg, "document.querySelector('#app').dataset.view === 'preview' && !document.querySelector('#pv-site').hidden")
    wait_js(pg, "!!document.querySelector('#site-frame').contentDocument && !!document.querySelector('#site-frame').contentDocument.querySelector('#card-grid .card')")
    check("site preview: renders real Pilog homepage cards with quick-pull buttons",
          pg.evaluate("""() => {
            const doc = document.querySelector('#site-frame').contentDocument;
            return !!doc.querySelector('link[href*="css/style.css"]')
              && doc.querySelectorAll('#card-grid article.card').length > 0
              && doc.querySelectorAll('.pilog-pick-btn').length > 0;
          }"""))
    # Pull osu-lyrics WYSIWYG directly from the embedded Pilog site homepage
    pg.evaluate("window.__gh.calls = []")
    pg.evaluate("""() => {
      const doc = document.querySelector('#site-frame').contentDocument;
      const btn = doc.querySelector('[data-pilog-pull="blogs/posts/toy/osu-lyrics.md"]');
      if (!btn) throw new Error('missing pull button for osu-lyrics');
      btn.click();
    }""")
    wait_js(pg, "document.querySelector('#app').dataset.view === 'write' && window.__pilogWrite.current().src && window.__pilogWrite.current().src.path === 'blogs/posts/toy/osu-lyrics.md'")
    load = gh(pg, "S.calls.find(c => c.path.includes('/contents/'))")
    check("site picker (WYSIWYG): clicking 拉取 on Pilog card pulls osu-lyrics anonymously",
          load["auth"] == "" and load["path"] == f"{REPO}/contents/blogs/posts/toy/osu-lyrics.md" and load["query"] == {"ref": "pilog"}
          and pg.evaluate("window.__pilogWrite.current().slug") == "osu-lyrics", repr(load))

    # Edit the pulled article locally and verify its edits reflect live on BOTH homepage & post page in Pilog site preview
    pg.fill("#f-title", "osu-lyrics 本地整站预览测试标题")
    pg.fill("#f-body", "本地实时改动验证：$E = mc^2$\n\n$$\n\\alpha + \\beta = \\gamma\n$$\n")
    pg.wait_for_timeout(450)
    pg.click(".tab[data-view=preview]")
    wait_js(pg, "document.querySelector('#site-frame').contentDocument && document.querySelector('#site-frame').contentDocument.body.innerText.includes('osu-lyrics 本地整站预览测试标题')")
    check("site preview: homepage card live-reflects local draft edits with 本地改动 badge",
          pg.evaluate("""() => {
            const doc = document.querySelector('#site-frame').contentDocument;
            const edited = doc.querySelector('#card-grid article.card.pilog-live-edited');
            return !!edited && edited.innerText.includes('osu-lyrics 本地整站预览测试标题') && edited.innerText.includes('本地改动');
          }"""))
    pg.click("#site-cur-btn")
    wait_js(pg, "document.querySelector('#site-frame').contentDocument && !!document.querySelector('#site-frame').contentDocument.querySelector('article.post.pilog-live-post-edited')")
    wait_js(pg, "document.querySelector('#site-frame').contentDocument && document.querySelector('#site-frame').contentDocument.querySelectorAll('.katex').length >= 1")
    check("site preview: post page reflects local title, body, and KaTeX equations in Pilog layout",
          pg.evaluate("""() => {
            const doc = document.querySelector('#site-frame').contentDocument;
            const h1 = doc.querySelector('article.post .post-title');
            const body = doc.querySelector('article.post .post-body');
            return !!h1 && h1.textContent === 'osu-lyrics 本地整站预览测试标题'
              && !!body && body.textContent.includes('本地实时改动验证')
              && doc.querySelectorAll('.katex').length >= 1;
          }"""))
    pg.click("#site-overlay-btn")
    wait_js(pg, "document.querySelector('#site-frame').contentDocument && !document.querySelector('#site-frame').contentDocument.querySelector('article.post.pilog-live-post-edited')")
    check("site preview: toggling 改动 OFF shows unmodified live Pilog article",
          pg.evaluate("document.querySelector('#site-frame').contentDocument.querySelector('article.post .post-title').textContent") != "osu-lyrics 本地整站预览测试标题")
    pg.click("#site-overlay-btn")
    pg.click("#site-pull-btn")
    wait_js(pg, "document.querySelector('#app').dataset.view === 'write'")
    pg.click(".tab[data-view=write]")
    pg.evaluate("window.__gh.calls = []")
    pg.evaluate("window.__pilogWrite.load('posts/toy/10pi.html')")
    wait_js(pg, "!document.querySelector('.sheet.is-open') && window.__pilogWrite.current().slug === '10pi'")
    check("live: programmatic loadRemote still works anonymously while token is bad",
          [(c["path"], c["auth"]) for c in gh(pg, "S.calls")] == [(f"{REPO}/contents/{LIVE_PATH}", "")],
          repr(gh(pg, "S.calls")))

    # ---- token → full repo tree in one request, folders expand from cache ----
    pg.click("#btn-drafts")
    pg.click("#d-menu")
    pg.click("#d-menu-pop [data-open=more]")
    pg.click("#sheet-more [data-open=connectors]")
    pg.fill("#tok-in", FAKE_TOKEN)
    pg.click("#btn-tok-save")
    wait_js(pg, "(document.querySelector('#tok-row').className || '').includes('is-set')")
    pg.click("#sheet-connectors [data-close]")
    pg.wait_for_timeout(250)
    pg.evaluate("window.__gh.calls = []")
    open_picker(2)
    lv = levels()
    check("picker (token): posts subtree from one Git Trees call on pilog",
          api() == ["/git/trees/pilog:blogs/posts?recursive=1"] and "仓库" in pg.inner_text("#pk-src")
          and [x["v"] for x in lv] == ["d:toy", "f:10pi.md"] and gh(pg, "S.calls[0].auth") == "Bearer " + FAKE_TOKEN, repr((api(), lv)))
    check("picker (token): dirs first, junk and asset-only folders skipped, drafts marked",
          lv[0]["o"] == ["d:notes", "d:reference", "d:toy"]
          and lv[1]["o"] == ["f:10pi.md", "f:osu-lyrics.md", "f:secret-wip.md"]
          and "secret-wip · 未发布" in lv[1]["t"] and "10pi" in lv[1]["t"], repr(lv))
    pg.select_option("#pk select[data-i='0']", "d:notes")
    grew = pg.evaluate("document.querySelectorAll('#pk select').length")
    pg.select_option("#pk select[data-i='1']", "d:ml")
    check("picker: expanding folders is synchronous and hits no network",
          grew == 2 and levels()[2]["o"] == ["f:softmax.md"] and len(api()) == 1, repr((grew, levels(), api())))
    pg.select_option("#pk select[data-i='2']", "f:softmax.md")
    wait_js(pg, "!document.querySelector('.sheet.is-open') && window.__pilogWrite.current().src.path === 'blogs/posts/notes/ml/softmax.md'")
    d = pg.evaluate("window.__pilogWrite.current()")
    check("picker: leaf loads through loadRemote with the token", d["category"] == "notes/ml" and d["slug"] == "softmax"
          and d["src"]["sha"] == "sha-softmax.md" and gh(pg, "S.calls[S.calls.length - 1].auth") == "Bearer " + FAKE_TOKEN,
          json.dumps(d, ensure_ascii=False)[:200])
    n = len(api())
    open_picker(3)
    check("picker: reopening restores the trail from cache, no new requests",
          [x["v"] for x in levels()] == ["d:notes", "d:ml", "f:softmax.md"] and len(api()) == n, repr(levels()))

    pg.evaluate("window.__gh.truncate = true; window.__gh.calls = []")
    pg.click("#pk-re")
    wait_js(pg, "document.querySelectorAll('#pk select').length === 3 && !document.querySelector('#pk select:disabled')")
    check("picker: truncated tree falls back to the blogs/posts subtree",
          api() == ["/git/trees/pilog:blogs/posts?recursive=1", "/contents/blogs?ref=pilog", "/git/trees/tree:blogs/posts?recursive=1"]
          and [x["v"] for x in levels()] == ["d:notes", "d:ml", "f:softmax.md"], repr((api(), levels())))
    pg.evaluate("window.__gh.truncate = false; window.__gh.offline = true")
    pg.click("#pk-re")
    wait_js(pg, "!!document.querySelector('#rm-out .pub-box.is-err [data-rm=relist]')")
    check("picker: offline refresh → message + retry, token kept", "网络" in pg.inner_text("#rm-out")
          and "is-bad" not in (pg.get_attribute("#tok-row", "class") or ""), pg.inner_text("#rm-out"))
    pg.evaluate("window.__gh.offline = false")
    pg.click("#rm-out [data-rm=relist]")
    wait_js(pg, "document.querySelectorAll('#pk select').length === 3 && !document.querySelector('#pk select:disabled')")
    check("picker: retry recovers the trail", [x["v"] for x in levels()] == ["d:notes", "d:ml", "f:softmax.md"]
          and pg.inner_text("#rm-out").strip() == "", repr(levels()))

    # ---- clearing the token switches back to the public catalog ----
    pg.click("#sheet-remote [data-close]")
    pg.wait_for_timeout(250)
    pg.click("#btn-drafts")
    pg.click("#d-menu")
    pg.click("#d-menu-pop [data-open=more]")
    pg.click("#sheet-more [data-open=connectors]")
    pg.click("#btn-tok-clear")
    pg.click("#sheet-connectors [data-close]")
    pg.wait_for_timeout(250)
    pg.evaluate("window.__gh.calls = []")
    hits = len(index_hits())
    open_picker(3)
    check("picker: token cleared → refetches the public index, no GitHub request",
          "已发布" in pg.inner_text("#pk-src") and api() == [] and len(index_hits()) == hits + 1
          and [x["v"] for x in levels()] == ["d:notes", "d:ml", "f:softmax.md"], repr((api(), index_hits(), levels())))
    check("picker: public index is fetched without credentials", site_reqs and all(h is None for _, h in site_reqs), repr(site_reqs[:3]))
    check("live: no page errors", not errs, "; ".join(errs))
    ctx.close()


def static_security_checks() -> None:
    html = bundle_writer_html(ROOT)
    parts = [p.read_text(encoding="utf-8") for p in sorted(WRITE_DIR.rglob("*")) if p.is_file() and p.suffix in (".html", ".js")]
    combined = html + "\n" + "\n".join(parts)
    import re
    check("security: no token literals or personal IPs in writer sources",
          not re.search(r"(github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|124\.220\.\d+\.\d+)", combined))
    csp = re.search(r'http-equiv="Content-Security-Policy" content="([^"]+)"', html)
    check("security: CSP limits connect-src to self + api.github.com + the public site + cloud sync",
          bool(csp) and "connect-src 'self' https://api.github.com https://meredith2328.github.io https: http://127.0.0.1:* http://localhost:*;" in csp.group(1), csp and csp.group(1))
    hosts = set(re.findall(r"fetch\(\s*[\"']([a-z]+://[^\"'/]+)", html)) | set(re.findall(r'(?:api|origin):\s*"([^"]+)"', html))
    check("security: only api.github.com and the public site are contacted",
          hosts == {"https://api.github.com", "https://meredith2328.github.io"}, repr(hosts))


def main() -> None:
    shutil.rmtree(TMP, ignore_errors=True)
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(
            viewport={"width": 412, "height": 860}, is_mobile=True, has_touch=True,
            accept_downloads=True,
        )
        ctx.add_init_script("""
            (() => {
              const original = HTMLTextAreaElement.prototype.setSelectionRange;
              window.__pilogCaretWrites = [];
              HTMLTextAreaElement.prototype.setSelectionRange = function (a, b, ...rest) {
                if (this.id === "f-body") window.__pilogCaretWrites.push([a, b]);
                return original.call(this, a, b, ...rest);
              };
            })();
        """)
        pg = ctx.new_page()
        block_external(pg)
        errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.goto(f"http://127.0.0.1:{PORT}/write", wait_until="domcontentloaded")
        pg.wait_for_function("!!window.__pilogWrite")
        check("page loads at /write", pg.title().startswith("pilog"), pg.title())

        # Android WebView can start its IME connection with an old selection
        # when the first pointer tap focuses the full-height editor. The page
        # must re-apply the visible caret after focus and the keyboard layout
        # change, otherwise the first typed character goes to the text end.
        pg.fill("#f-body", "0123456789abcdefghijklmnopqrstuvwxyz")
        pg.evaluate("""() => {
          document.querySelector("#f-body").blur();
          window.__pilogCaretWrites = [];
        }""")
        pg.locator("#f-body").click(position={"x": 80, "y": 20})
        pg.wait_for_timeout(180)
        caret = pg.evaluate("""() => {
          const el = document.querySelector("#f-body");
          return {
            a: el.selectionStart, b: el.selectionEnd,
            active: document.activeElement === el,
            last: window.__pilogCaretWrites.slice(-1)[0] || null,
          };
        }""")
        check("first editor focus re-syncs the visible caret",
              caret["active"] and caret["a"] == caret["b"] and caret["last"] == [caret["a"], caret["b"]],
              repr(caret))
        pg.keyboard.type("X")
        first_typed = pg.input_value("#f-body")
        check("first keystroke uses the visible caret, not the text end",
              first_typed == "012345X6789abcdefghijklmnopqrstuvwxyz", repr(first_typed))

        # Some Android IMEs bypass setSelectionRange and still commit the
        # first insertion at the old text end. The editor may only correct
        # that case when the DOM value proves the insertion was appended.
        pg.fill("#f-body", "0123456789abcdefghijklmnopqrstuvwxyz")
        pg.evaluate("""() => {
          const el = document.querySelector("#f-body");
          el.focus();
          el.setSelectionRange(6, 6);
          el.dispatchEvent(new InputEvent("beforeinput", {
            bubbles: true, cancelable: true, inputType: "insertText", data: "Q",
          }));
          el.value = el.value + "Q";
          el.dispatchEvent(new InputEvent("input", {
            bubbles: true, inputType: "insertText", data: "Q",
          }));
        }""")
        repaired = pg.evaluate("""() => {
          const el = document.querySelector("#f-body");
          return {value: el.value, a: el.selectionStart, b: el.selectionEnd};
        }""")
        check("IME append-at-end fallback repairs the first Latin insertion",
              repaired == {
                  "value": "012345Q6789abcdefghijklmnopqrstuvwxyz",
                  "a": 7, "b": 7,
              }, repr(repaired))

        pg.fill("#f-body", "0123456789abcdefghijklmnopqrstuvwxyz")
        pg.evaluate("""() => {
          const el = document.querySelector("#f-body");
          el.focus();
          el.setSelectionRange(6, 6);
          el.dispatchEvent(new CompositionEvent("compositionstart", {bubbles: true}));
          el.value = el.value + "中文";
          el.dispatchEvent(new CompositionEvent("compositionend", {
            bubbles: true, data: "中文",
          }));
        }""")
        composed = pg.evaluate("""() => {
          const el = document.querySelector("#f-body");
          return {value: el.value, a: el.selectionStart, b: el.selectionEnd};
        }""")
        check("IME append-at-end fallback repairs the first composed insertion",
              composed == {
                  "value": "012345中文6789abcdefghijklmnopqrstuvwxyz",
                  "a": 8, "b": 8,
              }, repr(composed))

        pg.fill("#f-title", "手机写作: 测试")
        pg.fill("#f-body", BODY)
        pg.click(".tab[data-view=meta]")
        pg.click("#cats [data-cat='notes/tools']")
        pg.fill("#tag-in", "工具，手机")
        pg.check("input[data-f=draft]", force=True)
        pg.wait_for_timeout(700)
        pg.reload(wait_until="domcontentloaded")
        pg.wait_for_function("!!window.__pilogWrite")
        cur = pg.evaluate("window.__pilogWrite.current()")
        check("autosave + restore after reload",
              cur["title"] == "手机写作: 测试" and cur["body"] == BODY
              and cur["category"] == "notes/tools" and cur["tags"] == ["工具", "手机"] and cur["draft"],
              json.dumps(cur, ensure_ascii=False)[:300])

        pg.click(".tab[data-view=preview]")
        md = pg.inner_html("#pv-out .md")
        check("preview: h2 / strong / code", '<h2 id="小标题">' in md and "<strong>加粗</strong>" in md and "<code>code</code>" in md, md[:300])
        check("preview: external link opens in new tab", 'href="https://example.com" target="_blank"' in md, md[:500])
        check("preview: wiki link", 'class="wikilink"' in md and ">站内<" in md)
        check("preview: callout", 'class="callout callout-tip"' in md and "提示标题" in md)
        check("preview: code block with lang tab", 'class="code-lang">python<' in md)
        check("preview: table", "<table>" in md and "<th>a</th>" in md)
        check("preview: repo image becomes placeholder", 'class="img-ph"' in md and "assets/cover-pixel.png" in md)
        check("preview: task item", 'class="task"' in md and "checked" in md)
        check("preview: 2-space item is a sibling, 4-space nests (pilog parity)",
              md.count("<ul>") == 2 and "<li>两空格（pilog 不嵌套）</li>" in md, md)

        pg.click(".cta")
        with pg.expect_download() as dl:
            pg.click("#btn-download")
        d = dl.value
        text = pathlib.Path(d.path()).read_text(encoding="utf-8")
        fm, body = split_front_matter(text)
        check("export: file name from title", d.suggested_filename.endswith(".md"), d.suggested_filename)
        check("export: front matter parsed by pilog",
              fm.get("title") == "手机写作: 测试" and fm.get("tags") == ["工具", "手机"] and fm.get("draft") is True
              and str(fm.get("date", "")).startswith(cur["date"]), repr(fm))
        check("export: body preserved", body.strip() == BODY.strip())
        pg.click("#sheet-export [data-close]")

        bad = []
        for t in TRICKY:
            out = pg.evaluate(
                "t => { const w = window.__pilogWrite, d = w.current(); const old = d.title;"
                " d.title = t; const s = w.build(); d.title = old; return s; }", t)
            got = split_front_matter(out)[0].get("title")
            if got != t:
                bad.append((t, got))
        check("export: tricky titles survive YAML", not bad, repr(bad))

        src = (ROOT / "blogs/posts/toy/anothertodo.md").read_text(encoding="utf-8")
        rt = pg.evaluate("s => { const w = window.__pilogWrite, d = w.parse(s, 'anothertodo.md');"
                         " return {slug: d.slug, file: (function(){ const c = w.current(); const keep = Object.assign({}, c);"
                         " Object.assign(c, d); const f = w.build(); Object.assign(c, keep); return f; })()}; }", src)
        a, _ = split_front_matter(src)
        b2, _ = split_front_matter(rt["file"])
        keys = ("title", "tags", "preview_image", "published", "hideInList")
        check("import → export round trip keeps front matter",
              rt["slug"] == "anothertodo" and all(a.get(k) == b2.get(k) for k in keys)
              and str(a.get("date")) == str(b2.get("date")),
              repr({k: (a.get(k), b2.get(k)) for k in keys + ("date",)}))

        blog = TMP / "blogs" / "posts" / "notes" / "tools"
        blog.mkdir(parents=True)
        (blog / "demo.md").write_text(text.replace("draft: true\n", ""), encoding="utf-8")
        from generator.assets import AssetMap
        from generator.content import scan_posts
        from generator.markdownx import MarkdownContext
        root = TMP / "blogs"
        posts = scan_posts(root, MarkdownContext(blog_root=root, assets=AssetMap(blog_root=root, out_root=TMP / "out")))
        check("exported file is picked up by scan_posts",
              len(posts) == 1 and posts[0].title == "手机写作: 测试" and posts[0].tags == ["工具", "手机"],
              repr([(x.title, x.tags) for x in posts]))

        pg.click("#btn-drafts")
        pg.click("#btn-new")
        pg.wait_for_timeout(300)
        n = pg.evaluate("JSON.parse(localStorage.getItem('pilog.write.index')).ids.length")
        check("new draft adds to the list", n == 2, n)
        check("new draft is written to storage right away",
              pg.evaluate("!!localStorage.getItem('pilog.write.d.' + window.__pilogWrite.current().id)"))
        pg.click("#btn-drafts")
        pg.click("#draft-list .drow:not(.is-active) [data-act=open]")
        pg.wait_for_timeout(200)
        check("switching drafts restores content", pg.input_value("#f-title") == "手机写作: 测试")
        n = pg.evaluate("JSON.parse(localStorage.getItem('pilog.write.index')).ids.length")
        check("blank draft is discarded when leaving it", n == 1, n)

        check("no page errors", not errs, "; ".join(errs))
        publish_checks(b)

        # plain static server over the build output = what GitHub Pages serves
        site = build_checks()
        class Quiet(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *a):
                pass

        handler = functools.partial(Quiet, directory=str(site))
        pages = http.server.ThreadingHTTPServer(("127.0.0.1", PORT + 1), handler)
        threading.Thread(target=pages.serve_forever, daemon=True).start()
        try:
            live_edit_checks(b, f"http://127.0.0.1:{PORT + 1}")
        finally:
            pages.shutdown()
        static_security_checks()
        b.close()
    shutil.rmtree(TMP, ignore_errors=True)
    srv.shutdown()
    print("ALL PASS" if ok else "SOME FAILED")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
