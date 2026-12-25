#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Playwright integration checks for pilog write's unified vault sync and views:
- view frontmatter (blog / book / compare) & auto-inferred category layouts
- consecutive [!position] callout .compare-grid grouping
- Cloud Hub sync: ping, PUT/SHA skip, move cleanup, pull list, ?path= loading, unsafe path block
- Offline/503 failure queue coalescing & recovery
- 409 conflict preservation with zero duplicate conflict files
- GitHub Direct Vault sync on target branch (no write/* branches, no PRs)
"""

from __future__ import annotations

import base64
import hashlib
import json
import pathlib
import sys
import threading
from urllib.parse import parse_qs, unquote, urlparse

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from util import block_external  # noqa: E402
from generator import server as serve  # noqa: E402
from generator.writer_bundle import bundle_writer_html  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

PORT = 8199
WRITE_DIR = ROOT / "apps" / "write"

srv = serve.ThreadingHTTPServer(("127.0.0.1", PORT), serve.Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()

ok = True


def check(name, cond, detail=""):
    global ok
    print(f"  [{'PASS' if cond else 'FAIL'}] {name}" + ("" if cond else f" — {detail}"))
    ok = ok and bool(cond)


def git_blob_sha(data: str | bytes) -> str:
    b = data.encode("utf-8") if isinstance(data, str) else data
    head = f"blob {len(b)}\0".encode("ascii")
    return hashlib.sha1(head + b).hexdigest()


class CloudHubMock:
    def __init__(self, token: str = "cloud-secret-123"):
        self.token = token
        self.files: dict[str, str] = {}
        self.assets: dict[str, bytes] = {}
        self.calls: list[dict] = []
        self.fail_status: int = 0

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        method = req.method
        if u.path == "/notes/write":
            return route.fulfill(
                status=200,
                content_type="text/html; charset=utf-8",
                body=bundle_writer_html(ROOT).encode(),
            )
        if u.path.startswith("/notes/write/"):
            rel = u.path[len("/notes/write/"):] or "index.html"
            target = (WRITE_DIR / rel).resolve()
            if target.is_relative_to(WRITE_DIR.resolve()) and target.is_file():
                ctype = (
                    "text/javascript; charset=utf-8" if target.suffix == ".js"
                    else "text/css; charset=utf-8" if target.suffix == ".css"
                    else "text/html; charset=utf-8"
                )
                return route.fulfill(status=200, content_type=ctype, body=target.read_bytes())
        if not u.path.startswith("/notes/api/v1/"):
            return route.continue_()

        ep = u.path[len("/notes"):]
        body_json = None
        if method in ("PUT", "POST") and req.post_data:
            try:
                body_json = json.loads(req.post_data)
            except Exception:
                body_json = None
        auth = req.headers.get("authorization", "")
        self.calls.append({"method": method, "ep": ep, "query": u.query, "auth": auth, "body": body_json})

        def jresp(status: int, obj: dict):
            route.fulfill(status=status, content_type="application/json", body=json.dumps(obj))

        if self.fail_status:
            return jresp(self.fail_status, {"error": f"simulated {self.fail_status}"})

        is_authed = auth == f"Bearer {self.token}"
        if ep == "/api/v1/ping":
            if not is_authed:
                return jresp(401, {"error": "unauthorized"})
            return jresp(200, {"ok": True, "mode": "pinotes-hub", "head": "abc123def", "base_path": "/notes"})

        if ep == "/api/v1/tree":
            entries = []
            for p, c in sorted(self.files.items()):
                entries.append({
                    "path": p, "sha": git_blob_sha(c), "size": len(c.encode("utf-8")),
                    "mtime": 1700000000, "kind": "md", "title": p.split("/")[-1], "view": "compare" if p.startswith("curator/") else "blog"
                })
            for ap, ab in sorted(self.assets.items()):
                entries.append({"path": ap, "sha": git_blob_sha(ab), "size": len(ab), "mtime": 1700000000, "kind": "asset"})
            return jresp(200, {"head": "abc123def", "server_time": 1700000000, "files": entries})

        if ep == "/api/v1/file" and method == "GET":
            q = parse_qs(u.query)
            p = unquote(q.get("path", [""])[0])
            if p not in self.files:
                return jresp(404, {"error": "not found"})
            c = self.files[p]
            return jresp(200, {"path": p, "kind": "md", "sha": git_blob_sha(c), "mtime": 1700000000, "content": c})

        if ep == "/api/v1/file" and method == "PUT":
            if not is_authed:
                return jresp(401, {"error": "unauthorized"})
            p = body_json["path"]
            c = body_json["content"]
            base_sha = (body_json.get("base_sha") or "").strip()
            save_copy = bool(body_json.get("save_conflict_copy"))
            new_sha = git_blob_sha(c)
            if p in self.files:
                cur_c = self.files[p]
                cur_sha = git_blob_sha(cur_c)
                if cur_sha == new_sha:
                    return jresp(200, {"ok": True, "path": p, "sha": new_sha, "unchanged": True, "web_url": f"/notes/{p}"})
                if base_sha and base_sha != cur_sha:
                    if save_copy:
                        stem = p.rsplit(".", 1)[0].split("/")[-1]
                        c_rel = f"conflicts/{stem}--conflict-{new_sha[:7]}.md"
                        if c_rel not in self.files:
                            self.files[c_rel] = c
                        return jresp(200, {"ok": True, "conflict_saved_as": c_rel, "current_sha": cur_sha, "current_content": cur_c})
                    return jresp(409, {"error": "conflict", "path": p, "current_sha": cur_sha, "current_content": cur_c})
            self.files[p] = c
            return jresp(200, {"ok": True, "path": p, "sha": new_sha, "unchanged": False, "web_url": f"/notes/{p}"})

        if ep == "/api/v1/file" and method == "DELETE":
            if not is_authed:
                return jresp(401, {"error": "unauthorized"})
            q = parse_qs(u.query)
            p = unquote(q.get("path", [""])[0])
            if p not in self.files:
                return jresp(404, {"error": "not found"})
            del self.files[p]
            return jresp(200, {"ok": True, "path": p, "deleted": True})

        if ep == "/api/v1/asset" and method == "PUT":
            if not is_authed:
                return jresp(401, {"error": "unauthorized"})
            self.assets[body_json["path"]] = base64.b64decode(body_json["content_b64"])
            return jresp(200, {"ok": True, "path": body_json["path"]})

        return jresp(404, {"error": "unknown endpoint"})


class GhVaultMock:
    def __init__(self, repo: str = "Meredith2328/pinotes-vault", token: str = "ghp_mockvaulttoken123456"):
        self.repo = repo
        self.token = token
        self.files: dict[str, str] = {}
        self.calls: list[dict] = []

    def handle(self, route):
        req = route.request
        u = urlparse(req.url)
        method = req.method
        prefix = f"/repos/{self.repo}"
        body_json = None
        if method in ("PUT", "POST", "DELETE") and req.post_data:
            try:
                body_json = json.loads(req.post_data)
            except Exception:
                body_json = None
        auth = req.headers.get("authorization", "")
        sub = u.path[len(prefix):] if u.path.startswith(prefix) else u.path
        self.calls.append({"method": method, "sub": sub, "query": u.query, "auth": auth, "body": body_json})

        def jresp(status: int, obj: dict | list):
            route.fulfill(status=status, content_type="application/json", body=json.dumps(obj))

        if auth != f"Bearer {self.token}":
            return jresp(401, {"message": "Bad credentials"})
        if sub == "" and method == "GET":
            return jresp(200, {"full_name": self.repo, "permissions": {"push": True}})
        if sub.startswith("/contents/"):
            rel = unquote(sub[len("/contents/"):])
            if method == "GET":
                if rel not in self.files:
                    return jresp(404, {"message": "Not Found"})
                c = self.files[rel]
                return jresp(200, {"type": "file", "path": rel, "sha": git_blob_sha(c), "encoding": "base64",
                                   "content": base64.b64encode(c.encode("utf-8")).decode("ascii")})
            if method == "PUT":
                raw = base64.b64decode(body_json["content"]).decode("utf-8")
                expected_sha = body_json.get("sha")
                if rel in self.files:
                    cur_sha = git_blob_sha(self.files[rel])
                    if expected_sha != cur_sha:
                        return jresp(409, {"message": "sha mismatch"})
                self.files[rel] = raw
                return jresp(200, {"content": {"path": rel, "sha": git_blob_sha(raw)}})
            if method == "DELETE":
                if rel in self.files:
                    del self.files[rel]
                return jresp(200, {"commit": {"sha": "del123"}})
        if sub.startswith("/git/trees/"):
            tree = [{"type": "blob", "path": k, "sha": git_blob_sha(v)} for k, v in sorted(self.files.items())]
            return jresp(200, {"tree": tree})
        return jresp(500, {"message": f"unexpected {method} {sub}"})


def main() -> None:
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={"width": 412, "height": 860}, is_mobile=True, has_touch=True)
        pg = ctx.new_page()
        errors: list[str] = []
        pg.on("pageerror", lambda e: errors.append(str(e)))

        hub = CloudHubMock()
        hub.files["curator/remote-seed.md"] = "---\ntitle: 远端策展样例\nview: compare\n---\n\n> [!position] A\n> pos a\n\n> [!position] B\n> pos b\n"
        ghv = GhVaultMock()

        block_external(pg)
        pg.route(f"http://127.0.0.1:{PORT}/notes/**", hub.handle)
        pg.route("https://api.github.com/**", ghv.handle)

        # ---- 1. view frontmatter, auto-inference & .compare-grid ----
        print("1. view layout & compare-grid")
        pg.goto(f"http://127.0.0.1:{PORT}/write", wait_until="domcontentloaded")
        pg.wait_for_function("!!window.__pilogWrite && !!window.__pilogWrite.sync")

        pg.fill("#f-title", "视图排版测试")
        pg.fill("#f-body", "> [!debate] 核心分歧\n> X vs Y\n\n> [!position] 立场 A\n> 观点一\n\n> [!position] 立场 B\n> 观点二\n\n> [!verdict] 结论\n> 结合实际。\n\n> [!tip] 单独提示\n> 不应进 grid。\n")
        pg.click(".tab[data-view=meta]")
        pg.click("#view-seg button[data-v='book']")
        check("view=book emits frontmatter view: book", "view: book" in pg.evaluate("window.__pilogWrite.build()"))
        pg.click(".tab[data-view=preview]")
        check("preview: book view adds .is-book", pg.locator("#pv-out article.post.is-book").count() == 1)

        pg.click(".tab[data-view=meta]")
        pg.click("#view-seg button[data-v='compare']")
        pg.click(".tab[data-view=preview]")
        check("preview: compare view adds .is-compare", pg.locator("#pv-out article.post.is-compare").count() == 1)
        check("preview: consecutive [!position] grouped in .compare-grid",
              pg.locator("#pv-out .compare-grid .callout-position").count() == 2
              and pg.locator("#pv-out .callout-debate").count() == 1
              and pg.locator("#pv-out .callout-verdict").count() == 1
              and pg.locator("#pv-out .compare-grid .callout-tip").count() == 0,
              pg.inner_html("#pv-out .md")[:400])

        pg.click(".tab[data-view=meta]")
        pg.click("#view-seg button[data-v='']")
        pg.click("#cats [data-cat='']")
        pg.fill("#cat-custom", "books/rust-for-rustaceans")
        pg.dispatch_event("#cat-custom", "change")
        check("auto view omits view: in frontmatter and infers book for books/*",
              "view:" not in pg.evaluate("window.__pilogWrite.build()")
              and pg.evaluate("window.__pilogWrite.sync.effectiveView()") == "book")
        pg.fill("#cat-custom", "curator")
        pg.dispatch_event("#cat-custom", "change")
        check("auto view infers compare for curator/*",
              pg.evaluate("window.__pilogWrite.sync.effectiveView()") == "compare")

        # ---- 2. Cloud Hub sync, sub-path auto-detect, SHA skip, move cleanup, pull, ?path= ----
        print("2. Cloud Hub sync & sub-path ?path=")
        pg2 = ctx.new_page()
        pg2.on("pageerror", lambda e: errors.append(str(e)))
        block_external(pg2)
        pg2.route(f"http://127.0.0.1:{PORT}/notes/**", hub.handle)
        pg2.route("https://api.github.com/**", ghv.handle)
        pg2.goto(f"http://127.0.0.1:{PORT}/notes/write", wait_until="domcontentloaded")
        pg2.wait_for_function("() => window.__pilogWrite && window.__pilogWrite.sync")

        detected_url = pg2.evaluate("window.__pilogWrite.sync.config().cloudUrl")
        check("detectCloudBase auto-populates /notes on /notes/write", detected_url == "/notes", repr(detected_url))

        pg2.click("#btn-drafts")
        pg2.click("#d-menu")
        pg2.click('#d-menu-pop [data-open="more"]')
        check("设置 has 3 clean .mrow rows",
              pg2.locator("#sheet-more .mrow").count() == 3)
        pg2.click('#sheet-more [data-open="connectors"]')
        pg2.wait_for_selector("#sheet-connectors.is-open")
        pg2.wait_for_timeout(300)
        pg2.locator("#card-conn-hub > summary").scroll_into_view_if_needed()
        pg2.click("#card-conn-hub > summary")
        pg2.locator("#conn-hub-on").scroll_into_view_if_needed()
        pg2.check("#conn-hub-on")
        pg2.fill("#sync-cloud-tok", hub.token)
        pg2.locator("#btn-sync-save").scroll_into_view_if_needed()
        pg2.click("#btn-sync-save")
        pg2.wait_for_selector("#sync-msg .note.ok")
        check("Cloud Hub ping succeeded", "abc123d" in pg2.inner_text("#sync-msg"), pg2.inner_text("#sync-msg"))

        pg2.click("#btn-sync-pull")
        pg2.wait_for_selector("#sheet-remote.is-open")
        pg2.wait_for_selector('#rm-vault-list [data-sync-open="curator/remote-seed.md"]')
        pg2.click('#rm-vault-list [data-sync-open="curator/remote-seed.md"]')
        pg2.wait_for_function("() => window.__pilogWrite.current().slug === 'remote-seed'")
        check("Remote click loaded note into editor with curator category and blogPublish=false",
              pg2.evaluate("() => { const c = window.__pilogWrite.current(); return c.category === 'curator' && c.blogPublish === false; }"))

        # New draft -> sync -> verify git blob sha matches Python git_blob_sha
        pg2.click("#btn-drafts")
        pg2.click("#btn-new")
        pg2.fill("#f-title", "云端同步校验")
        pg2.fill("#f-body", "内容一：测试 SHA-1 与去重。")
        pg2.click(".tab[data-view=meta]")
        pg2.click("#cats [data-cat='']")
        pg2.fill("#cat-custom", "curator")
        pg2.dispatch_event("#cat-custom", "change")
        pg2.fill("#f-slug", "cloud-check")
        pg2.dispatch_event("#f-slug", "blur")
        hub.calls.clear()
        res = pg2.evaluate("window.__pilogWrite.sync.now()")
        built = pg2.evaluate("window.__pilogWrite.build()")
        expected_sha = git_blob_sha(built)
        check("Cloud Hub PUT created curator/cloud-check.md with matching git blob sha",
              "curator/cloud-check.md" in hub.files
              and pg2.evaluate("window.__pilogWrite.current().vault.sha") == expected_sha
              and git_blob_sha(hub.files["curator/cloud-check.md"]) == expected_sha,
              repr((res, list(hub.files.keys()), expected_sha)))

        hub.calls.clear()
        res2 = pg2.evaluate("window.__pilogWrite.sync.now()")
        put_count = len([c for c in hub.calls if c["method"] == "PUT"])
        check("Unchanged draft skips PUT (0 extra PUTs)", put_count == 0, repr(hub.calls))

        # Rename slug -> creates new path & deletes old path
        pg2.fill("#f-slug", "cloud-check-renamed")
        pg2.dispatch_event("#f-slug", "blur")
        hub.calls.clear()
        pg2.evaluate("window.__pilogWrite.sync.now()")
        check("Moved note puts new path and deletes old path cleanly",
              "curator/cloud-check-renamed.md" in hub.files and "curator/cloud-check.md" not in hub.files,
              repr(list(hub.files.keys())))

        # ?path= deep link loads Cloud Hub file directly without touching GitHub
        pg2.goto(f"http://127.0.0.1:{PORT}/notes/write?path=curator/remote-seed.md", wait_until="domcontentloaded")
        pg2.wait_for_function("() => window.__pilogWrite.current().slug === 'remote-seed'")
        check("?path=curator/... loads via Cloud Hub",
              pg2.evaluate("window.__pilogWrite.current().vault.path === 'curator/remote-seed.md'") and len(ghv.calls) == 0)

        # Unsafe ?path= traversal must be refused without network calls
        hub.calls.clear()
        ghv.calls.clear()
        pg2.goto(f"http://127.0.0.1:{PORT}/notes/write?path=../../.github/workflows/deploy.yml", wait_until="domcontentloaded")
        pg2.wait_for_selector("#rm-out .pub-box.is-err")
        check("Unsafe ?path= still rejected without touching Hub or GitHub",
              "路径无效" in pg2.inner_text("#rm-out") and len(hub.calls) == 0 and len(ghv.calls) == 0)

        # ---- 3. Offline / 503 failure coalescing (5 edits -> 1 PUT on recovery) ----
        print("3. 503 failure queue coalescing & recovery")
        pg2.click("#sheet-remote [data-close]")
        pg2.wait_for_timeout(150)
        pg2.click("#btn-drafts")
        pg2.click("#btn-new")
        pg2.fill("#f-title", "队列合并测试")
        hub.fail_status = 503
        hub.calls.clear()
        for idx in range(1, 6):
            pg2.fill("#f-body", f"离线修改第 {idx} 版正文。")
            pg2.keyboard.press("Control+s")
            pg2.evaluate("window.__pilogWrite.sync.flush({ force: true })")
            pg2.wait_for_timeout(80)
        st = pg2.evaluate("window.__pilogWrite.sync.status()")
        check("5 failing edits coalesce into 1 queue entry", st["queueCount"] == 1, repr(st))

        hub.fail_status = 0
        hub.calls.clear()
        pg2.evaluate("window.dispatchEvent(new Event('online'))")
        pg2.wait_for_function("() => window.__pilogWrite.sync.status().queueCount === 0")
        puts_after = [c for c in hub.calls if c["method"] == "PUT" and c["ep"] == "/api/v1/file"]
        check("Recovery sends exactly 1 PUT with latest text",
              len(puts_after) == 1 and "离线修改第 5 版正文" in puts_after[0]["body"]["content"],
              repr(puts_after))

        # ---- 4. 409 conflict without losing data or creating duplicate copies ----
        print("4. 409 conflict deterministic copy (no duplicate spam)")
        cur_path = pg2.evaluate("window.__pilogWrite.sync.pathOf()")
        hub.files[cur_path] = "---\ntitle: Obsidian 远端修改\n---\n\n这是 Obsidian 端修改后的内容。\n"
        pg2.fill("#f-body", "手机端离线后继续改的内容（冲突版本）。")
        hub.calls.clear()
        res_cf = pg2.evaluate("window.__pilogWrite.sync.now()")
        local_built = pg2.evaluate("window.__pilogWrite.build()")
        cf_name = f"conflicts/{cur_path.split('/')[-1][:-3]}--conflict-{git_blob_sha(local_built)[:7]}.md"
        check("409 conflict keeps remote untouched and saves deterministic conflict copy",
              res_cf and res_cf.get("results", [{}])[0].get("reason") == "conflict"
              and "Obsidian 端修改后" in hub.files[cur_path]
              and cf_name in hub.files
              and "手机端离线后继续改的内容" in hub.files[cf_name],
              repr((res_cf, list(hub.files.keys()))))

        hub.calls.clear()
        pg2.evaluate("window.__pilogWrite.sync.now()")
        pg2.evaluate("window.__pilogWrite.sync.flush({ force: true })")
        conflict_keys = [k for k in hub.files if k.startswith("conflicts/")]
        check("Repeated sync retries produce 0 duplicate conflict files",
              len(conflict_keys) == 1, repr(conflict_keys))

        check("Retry never turns a 409 into an overwrite",
              "Obsidian 端修改后" in hub.files[cur_path] and not hub.calls)
        pg2.reload()
        pg2.wait_for_function("() => !!window.__pilogWrite")
        check("Conflict survives restart", pg2.evaluate("!!__pilogWrite.sync.status().conflict"))
        pg2.evaluate("__pilogWrite.sync.config({auto: false})")
        pg2.fill("#f-body", "new offline changes")
        pg2.evaluate("__pilogWrite.sync.now()")
        check("Editing a conflicted draft cannot implicitly resolve it",
              "Obsidian 端修改后" in hub.files[cur_path] and sum(k.startswith("conflicts/") for k in hub.files) == 1)
        pg2.click("#status-pill")
        pg2.click("#btn-sync-use-remote")
        pg2.wait_for_function("() => !__pilogWrite.current().vault.conflict")
        check("Use remote refreshes in place and archives latest local text",
              "Obsidian 端修改后" in pg2.input_value("#f-body") and pg2.evaluate("""path => {
                const ids = JSON.parse(localStorage['pilog.write.index']).ids;
                return ids.some(id => {
                  const d = JSON.parse(localStorage['pilog.write.d.'+id]);
                  return d.backupOf === path && d.archived && !d.vault && d.body === 'new offline changes';
                });
              }""", cur_path))

        print("4b. Single and batch pull share one binding per path")
        path = "posts/toy/sample-a.md"
        other = "posts/toy/sample-b.md"
        header = "---\ntitle: Sample draft\npin: true\n---\n\n"
        hub.files[path] = header + "old"
        hub.files[other] = header + "another"
        def open_file(name):
            return pg2.evaluate("p => __pilogWrite.sync.open(p)", name)
        def drafts():
            return pg2.evaluate("""() => JSON.parse(localStorage['pilog.write.index']).ids
                .map(id => JSON.parse(localStorage['pilog.write.d.'+id]))""")
        check("Diagnostics stay empty by default", pg2.evaluate("__pilogWrite.sync.debugLog().length === 0"))
        pg2.evaluate("__pilogWrite.sync.debug(true)")
        first = open_file(path)["id"]
        second = open_file(other)["id"]
        check("Same title, different files stay separate",
              first != second and all(d["title"] == "Sample draft" and d["pinned"]
                                      for d in drafts() if d["id"] in (first, second)))
        lines = pg2.evaluate("__pilogWrite.sync.debugLog()")
        check("Diagnostics exclude file names and content", len(lines) > 1 and
              all(x not in str(lines) for x in ("sample-a", "sample-b", "Sample draft", hub.token)))
        pg2.evaluate("__pilogWrite.sync.debug(false)")
        check("Disabling diagnostics clears the buffer", not pg2.evaluate("__pilogWrite.sync.debugLog()"))
        open_file(path)
        pg2.fill("#f-body", "local fast edit")
        hub.files[path] = header + "remote edit"
        check("Fast local edit vs remote edit produces a conflict",
              open_file(path).get("reason") == "conflict" and pg2.input_value("#f-body") == "local fast edit")
        open_file(path)
        res = pg2.evaluate("__pilogWrite.sync.pullUpdates()")
        check("Repeated open or pull cannot clone a dirty article",
              path in res["skippedDirty"] and len([d for d in drafts() if (d.get("vault") or {}).get("path") == path]) == 1)
        hub.files[path] = header + "remote advanced again"
        pg2.click("#btn-sync-use-remote")
        pg2.wait_for_function("() => __pilogWrite.current().vault.conflict?.remoteContent.includes('advanced')")
        check("A stale resolution requires a new comparison", pg2.input_value("#f-body") == "local fast edit")
        pg2.click("#btn-sync-use-remote")
        pg2.wait_for_function("() => !__pilogWrite.current().vault.conflict")
        check("Latest remote adopted under the original ID", pg2.evaluate("__pilogWrite.current().id") == first)
        pg2.evaluate("""() => {
          const key = 'pilog.write.index';
          const idx = JSON.parse(localStorage[key]);
          const old = {...__pilogWrite.current(), id:'older-copy', body:'shorter version', pin:false, pinned:false};
          idx.ids.push(old.id, idx.active);
          localStorage[key] = JSON.stringify(idx);
          localStorage['pilog.write.d.'+old.id] = JSON.stringify(old);
        }""")
        for _ in range(2):
            pg2.reload()
            pg2.wait_for_function("() => !!window.__pilogWrite")
        ds = drafts()
        check("Legacy duplicate migration is idempotent, retaining both bodies",
              sum((d.get("vault") or {}).get("path") == path for d in ds) == 1 and
              any(d["id"] == "older-copy" and d["archived"] and d["body"] == "shorter version"
                  and d.get("backupOf") == path and not d.get("vault") for d in ds) and
              pg2.evaluate("__pilogWrite.current().id") == first)
        hub.files[path] = header + "new clean version"
        pg2.evaluate("__pilogWrite.sync.pullUpdates()")
        check("Clean pull updates only the owner and keeps independent namesakes",
              "new clean version" in pg2.input_value("#f-body") and
              any(d["id"] == second and "another" in d["body"] for d in drafts()))
        pg2.fill("#f-body", "offline A")
        hub.files[path] = header + "changed A"
        pg2.evaluate("__pilogWrite.sync.now()")
        pg2.evaluate("id => __pilogWrite.open(id)", second)
        pg2.fill("#f-body", "unsent B")
        pg2.evaluate("__pilogWrite.sync.config({auto:true})")
        pg2.evaluate("__pilogWrite.stage(true)")
        pg2.click("#status-pill")
        pg2.once("dialog", lambda dialog: dialog.accept())
        pg2.click("#btn-sync-force-push")
        pg2.wait_for_function("() => !__pilogWrite.sync.status().busy")
        check("Resolve targets the conflicted draft only, not the editor or the whole queue",
              "offline A" in hub.files[path] and "another" in hub.files[other])
        pg2.evaluate("__pilogWrite.sync.now()")

        # ---- 5. GitHub Direct Vault sync (0 write/ branches, 0 PRs) ----
        print("5. GitHub Direct Vault sync")
        pg2.evaluate("""([t]) => {
          localStorage.setItem('pilog.write.ghToken', t);
          location.reload();
        }""", [ghv.token])
        pg2.wait_for_function("() => window.__pilogWrite && window.__pilogWrite.sync")
        pg2.evaluate("""([repo]) => {
          window.__pilogWrite.sync.config({ mode: 'github', ghRepo: repo, ghBranch: 'main', ghDir: 'notes', auto: false });
        }""", [ghv.repo])
        pg2.click("#btn-drafts")
        pg2.click("#btn-new")
        pg2.fill("#f-title", "GitHub Vault 直连测试")
        pg2.fill("#f-body", "直连提交到 notes/posts/ 目录。")
        pg2.click(".tab[data-view=meta]")
        pg2.click("#cats [data-cat='toy']")
        pg2.fill("#f-slug", "direct-vault")
        pg2.dispatch_event("#f-slug", "blur")
        pg2.click(".tab[data-view=write]")
        ghv.calls.clear()
        pg2.evaluate("window.__pilogWrite.sync.now()")
        v_path = "notes/posts/toy/direct-vault.md"
        check("GitHub Direct Vault writes on main with zero write/ branches or PRs",
              v_path in ghv.files
              and all(c["sub"] != "/pulls" and not c["sub"].startswith("/git/refs") for c in ghv.calls)
              and any(c["method"] == "PUT" and (c["body"] or {}).get("branch") == "main" for c in ghv.calls),
              repr((list(ghv.files.keys()), [(c["method"], c["sub"]) for c in ghv.calls])))

        ghv.calls.clear()
        pg2.evaluate("window.__pilogWrite.sync.now()")
        check("GitHub Direct Vault skips unchanged file (0 PUTs)",
              len([c for c in ghv.calls if c["method"] == "PUT"]) == 0, repr(ghv.calls))

        # Diverged remote sha triggers deterministic conflict copy on GitHub Vault too
        ghv.files[v_path] = "---\ntitle: 远端改过\n---\n\nRemote edit on GitHub main.\n"
        pg2.fill("#f-body", "本地修改冲突版本 on GitHub Vault。")
        ghv.calls.clear()
        res_gh_cf = pg2.evaluate("window.__pilogWrite.sync.now()")
        gh_built = pg2.evaluate("window.__pilogWrite.build()")
        gh_cf_path = f"notes/conflicts/direct-vault--conflict-{git_blob_sha(gh_built)[:7]}.md"
        check("GitHub Vault conflict saves single copy and leaves main file intact",
              gh_cf_path in ghv.files and "Remote edit on GitHub main" in ghv.files[v_path]
              and res_gh_cf and res_gh_cf.get("results", [{}])[0].get("reason") == "conflict",
              repr((list(ghv.files.keys()), res_gh_cf)))

        check("no unexpected page errors", len(errors) == 0, "\n".join(errors))
        b.close()

    print("ALL PASS" if ok else "FAILURES")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
