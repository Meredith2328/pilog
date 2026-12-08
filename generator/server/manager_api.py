from __future__ import annotations

import json
import mimetypes
from pathlib import Path

from PIL import Image

from generator.config import DEFAULTS, Config
from generator.content import scan_posts, sorted_for_cards, split_front_matter
from generator.editor import (
    analyze_markdown,
    import_markdown,
    safe_path,
    update_front_matter,
    update_post_meta,
    update_post_source,
)
from generator.nav import parse_nav, serialize_nav
from generator.publish import preview_publish_diff, run_publish
from generator.server import state


class ManagerApiMixin:
    """Localhost-only REST API mixin for apps/manager/ and dev server tooling."""

    def _api_get(self, path: str, qs: dict):
        if path == "/api/config":
            cfg = Config.load(state.CONFIG_PATH).raw
            self._send_json({"ok": True, "config": cfg, "path": "config.json"})
            return
        if path == "/api/publish/config":
            cfg = json.loads(state.CONFIG_PATH.read_text(encoding="utf-8"))
            pub = cfg.get("publish", {})
            token_path = state.ROOT / pub.get("token_file", ".publish-token")
            self._send_json(
                {
                    "ok": True,
                    "repo": pub.get("repo", ""),
                    "branch": pub.get("branch", "main"),
                    "token_file": pub.get("token_file", ".publish-token"),
                    "has_token": token_path.is_file(),
                }
            )
            return
        if path == "/api/publish/preview":
            self._send_json(preview_publish_diff(build=True))
            return
        if path == "/api/nav":
            nav_file = self.blog_root / "nav.md"
            items = (
                parse_nav(nav_file.read_text(encoding="utf-8"))
                if nav_file.exists()
                else []
            )
            self._send_json({"ok": True, "items": items, "path": "blogs/nav.md"})
            return
        if path == "/api/posts":
            ctx = state.blog_ctx()
            posts = scan_posts(self.blog_root, ctx)
            payload = [state.post_payload(p) for p in sorted_for_cards(posts)]
            self._send_json({"ok": True, "posts": payload})
            return
        if path == "/api/post/source":
            rel = qs.get("rel", [""])[0]
            p = self._safe_blog_path(rel + ".md")
            if p is None or not p.is_file():
                self._send_json({"ok": False, "error": "post not found"}, 404)
                return
            self._send_json(
                {"ok": True, "source": p.read_text(encoding="utf-8"), "path": "blogs/" + rel + ".md"}
            )
            return
        if path == "/api/brand":
            self._send_json(
                {
                    "ok": True,
                    "logo": (self.blog_root / "assets" / "logo.png").exists(),
                    "header": (self.blog_root / "assets" / "header.png").exists(),
                    "paths": {
                        "logo": "blogs/assets/logo.png",
                        "header": "blogs/assets/header.png",
                    },
                }
            )
            return
        if path == "/api/tree":
            self._api_tree()
            return
        if path == "/api/list":
            self._api_list(qs.get("dir", [""])[0])
            return
        if path == "/api/thumb":
            self._api_thumb(qs.get("path", [""])[0])
            return
        if path == "/api/file":
            self._api_file(qs.get("path", [""])[0])
            return
        self._send_json({"ok": False, "error": "not found"}, 404)

    def _api_post(self, path: str):
        if path == "/api/undo":
            self._api_undo()
            return
        if path == "/api/redo":
            self._api_redo()
            return
        if path == "/api/config":
            self._api_config()
            return
        if path == "/api/config/reset":
            self._api_config_reset()
            return
        if path == "/api/publish/config":
            self._api_publish_config()
            return
        if path == "/api/publish":
            self._api_publish()
            return
        if path == "/api/nav":
            self._api_nav()
            return
        if path == "/api/post/meta":
            self._api_post_meta()
            return
        if path == "/api/post/source":
            self._api_post_source()
            return
        if path == "/api/posts/order":
            self._api_posts_order()
            return
        if path == "/api/analyze-md":
            self._api_analyze_md()
            return
        if path == "/api/import-md":
            self._api_import_md()
            return
        if path == "/api/brand":
            self._api_brand_upload()
            return
        if path == "/api/rebuild":
            self._send_json(state.run_rebuild())
            return
        if path == "/api/rebuild/if-stale":
            with state._rebuild_cond:
                if state._building:
                    state._rebuild_cond.wait()
                    self._send_json({
                        "ok": state._last_rebuild_ok,
                        "rebuilt": True,
                        "duration": state._last_rebuild_duration,
                        "error": state._last_rebuild_error or None,
                        "waited": True,
                    })
                    return
            if not self._graph_is_stale():
                self._send_json({"ok": True, "rebuilt": False, "duration": 0})
                return
            self._send_json(state.run_rebuild())
            return
        if path == "/api/upload":
            self._api_upload()
            return
        self._send_json({"ok": False, "error": "not found"}, 404)

    def _api_delete(self, path: str, qs: dict):
        if path == "/api/file":
            self._api_delete_file(qs.get("path", [""])[0])
            return
        if path == "/api/brand":
            self._api_brand_delete(qs.get("kind", [""])[0])
            return
        self._send_json({"ok": False, "error": "not found"}, 404)

    def _api_config(self):
        body = self._read_json()
        if not body or "updates" not in body:
            self._send_json({"ok": False, "error": "bad payload"}, 400)
            return
        target = state.CONFIG_PATH
        before = state.snap(target)
        cfg = json.loads(target.read_text(encoding="utf-8"))

        def merge(base: dict, upd: dict):
            for k, v in upd.items():
                if isinstance(v, dict) and isinstance(base.get(k), dict):
                    merge(base[k], v)
                else:
                    base[k] = v

        merge(cfg, body["updates"])
        target.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        after = state.snap(target)
        state.record_change(before, after, "config.json")
        state.mark_dirty()
        self._send_json({"ok": True, "files": state.files_list(after), "config": cfg})

    def _api_config_reset(self):
        target = state.CONFIG_PATH
        before = state.snap(target)
        defaults = json.loads(json.dumps(DEFAULTS))
        target.write_text(json.dumps(defaults, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        after = state.snap(target)
        state.record_change(before, after, "reset config")
        state.mark_dirty()
        self._send_json({"ok": True, "files": state.files_list(after), "config": defaults})

    def _api_publish_config(self):
        body = self._read_json()
        if not isinstance(body, dict):
            self._send_json({"ok": False, "error": "bad payload"}, 400)
            return
        cfg_path = state.CONFIG_PATH
        before_cfg = state.snap(cfg_path)
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        pub = cfg.setdefault("publish", {})
        if "repo" in body:
            pub["repo"] = str(body["repo"]).strip()
        if "branch" in body:
            pub["branch"] = str(body["branch"]).strip() or "main"
        cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        after_cfg = state.snap(cfg_path)
        state.record_change(before_cfg, after_cfg, "publish config")
        token = str(body.get("token") or "").strip()
        token_path = state.ROOT / pub.get("token_file", ".publish-token")
        if token:
            before_tok = state.snap(token_path)
            token_path.write_text(token + "\n", encoding="utf-8")
            after_tok = state.snap(token_path)
            state.record_change(before_tok, after_tok, "publish token")
        self._send_json(
            {
                "ok": True,
                "files": [
                    {"path": "config.json", "action": "modified"},
                    {"path": str(token_path.relative_to(state.ROOT)).replace("\\", "/"), "action": "updated"},
                ],
                "has_token": token_path.is_file(),
            }
        )

    def _api_publish(self):
        body = self._read_json() or {}
        result = run_publish(
            message=str(body.get("message") or "").strip() or None,
            build=True,
        )
        self._send_json({"ok": result["ok"], **result})

    def _api_nav(self):
        body = self._read_json()
        if not body or "items" not in body:
            self._send_json({"ok": False, "error": "bad payload"}, 400)
            return
        target = self.blog_root / "nav.md"
        before = state.snap(target)
        target.write_text("# 导航\n\n" + serialize_nav(body["items"]), encoding="utf-8")
        after = state.snap(target)
        state.record_change(before, after, "blogs/nav.md")
        state.mark_dirty()
        self._send_json({"ok": True, "files": state.files_list(after), "items": body["items"]})

    def _api_post_meta(self):
        body = self._read_json()
        rel = (body or {}).get("rel", "")
        updates = (body or {}).get("updates", {})
        if not rel or not updates:
            self._send_json({"ok": False, "error": "bad payload"}, 400)
            return
        p = safe_path(self.blog_root, rel + ".md")
        if p is None or not p.is_file():
            self._send_json({"ok": False, "error": "post not found"}, 404)
            return
        before = state.snap(p)
        changed = update_post_meta(self.blog_root, rel, updates)
        after = state.snap(p)
        state.record_change(before, after, "blogs/" + rel + ".md")
        state.mark_dirty()
        self._send_json({"ok": True, "files": state.files_list(after), "changed": changed})

    def _api_post_source(self):
        body = self._read_json()
        rel = (body or {}).get("rel", "")
        source = (body or {}).get("source", "")
        if not rel or not isinstance(source, str):
            self._send_json({"ok": False, "error": "bad payload"}, 400)
            return
        p = safe_path(self.blog_root, rel + ".md")
        if p is None or not p.is_file():
            self._send_json({"ok": False, "error": "post not found"}, 404)
            return
        before = state.snap(p)
        changed = update_post_source(self.blog_root, rel, source)
        after = state.snap(p)
        state.record_change(before, after, "blogs/" + rel + ".md")
        state.mark_dirty()
        self._send_json({"ok": True, "files": state.files_list(after), "changed": changed})

    def _api_posts_order(self):
        body = self._read_json()
        items = (body or {}).get("items")
        if not isinstance(items, list):
            self._send_json({"ok": False, "error": "bad payload"}, 400)
            return
        before, after, changed = [], [], []
        for index, item in enumerate(items):
            rel = str(item.get("rel", ""))
            pin = bool(item.get("pin", False))
            p = safe_path(self.blog_root, rel + ".md")
            if p is None or not p.is_file():
                continue
            fm, _ = split_front_matter(p.read_text(encoding="utf-8"))
            if fm.get("pin", False) == pin and fm.get("order") == index:
                continue
            before.append((p, state.read_bytes(p)))
            update_front_matter(p, {"pin": pin, "order": index})
            after.append((p, state.read_bytes(p)))
            changed.append({"path": "blogs/" + rel + ".md", "action": "modified"})
        if before:
            state.record_change(before, after, "post order")
            state.mark_dirty()
        self._send_json({"ok": True, "files": changed})

    def _api_brand_upload(self):
        kind = (self.headers.get("X-Kind") or "").strip().lower()
        if kind not in ("logo", "header"):
            self._send_json({"ok": False, "error": "kind must be logo|header"}, 400)
            return
        body = self._read_body()
        if not body:
            self._send_json({"ok": False, "error": "empty body"}, 400)
            return
        assets = self.blog_root / "assets"
        assets.mkdir(parents=True, exist_ok=True)
        target = assets / f"{kind}.png"
        before = state.snap(target)
        target.write_bytes(body)
        after = state.snap(target)
        state.record_change(before, after, f"blogs/assets/{kind}.png")
        state.mark_dirty()
        self._send_json(
            {"ok": True, "kind": kind, "files": state.files_list(after), "path": f"blogs/assets/{kind}.png"}
        )

    def _api_brand_delete(self, kind: str):
        if kind not in ("logo", "header"):
            self._send_json({"ok": False, "error": "kind must be logo|header"}, 400)
            return
        target = self.blog_root / "assets" / f"{kind}.png"
        if not target.is_file():
            self._send_json({"ok": True, "files": []})
            return
        before = state.snap(target)
        target.unlink()
        after = state.snap(target)
        state.record_change(before, after, f"blogs/assets/{kind}.png")
        state.mark_dirty()
        self._send_json(
            {"ok": True, "kind": kind, "files": [{"path": f"blogs/assets/{kind}.png", "action": "deleted"}]}
        )

    def _api_undo(self):
        res = state.pop_undo()
        self._send_json({"ok": True, **(res or {"files": []})})

    def _api_redo(self):
        res = state.pop_redo()
        self._send_json({"ok": True, **(res or {"files": []})})

    def _api_tree(self):
        def walk(d: Path) -> list:
            out = []
            for sub in sorted(d.iterdir(), key=lambda p: p.name.lower()):
                if sub.is_dir() and not sub.name.startswith((".", "_")):
                    rel = sub.relative_to(self.blog_root).as_posix()
                    out.append({"name": sub.name, "path": rel, "children": walk(sub)})
            return out

        self._send_json({"ok": True, "root": str(self.blog_root), "dirs": walk(self.blog_root)})

    def _api_list(self, dir_rel: str):
        d = self._safe_blog_path(dir_rel)
        if d is None or not d.is_dir():
            self._send_json({"ok": False, "error": "invalid dir"}, 400)
            return
        images, docs, dirs = [], [], []
        for item in sorted(d.iterdir(), key=lambda p: p.name.lower()):
            if item.is_dir() and not item.name.startswith((".", "_")):
                dirs.append(item.name)
            elif item.is_file() and item.suffix.lower() in state.IMAGE_EXTS:
                rel = item.relative_to(self.blog_root).as_posix()
                images.append({"name": item.name, "path": rel, "size": item.stat().st_size, "mtime": int(item.stat().st_mtime)})
            elif item.is_file() and item.suffix.lower() == ".md":
                rel = item.relative_to(self.blog_root).as_posix()
                docs.append({"name": item.name, "path": rel, "size": item.stat().st_size, "mtime": int(item.stat().st_mtime)})
        self._send_json({"ok": True, "dir": dir_rel, "dirs": dirs, "images": images, "docs": docs, "root": str(self.blog_root)})

    def _api_analyze_md(self):
        body = self._read_json()
        files = (body or {}).get("files") or []
        if not isinstance(files, list):
            self._send_json({"ok": False, "error": "bad payload"}, 400)
            return
        report = analyze_markdown(
            self.blog_root, files,
            imported_images=[str(i.get("rel", "")) for i in ((body or {}).get("images") or [])],
        )
        self._send_json({"ok": True, "report": report})

    def _api_import_md(self):
        body = self._read_json()
        if not isinstance(body, dict):
            self._send_json({"ok": False, "error": "bad payload"}, 400)
            return
        files = body.get("files") or []
        images = body.get("images") or []
        before = []
        for img in images:
            p = safe_path(self.blog_root, str(img.get("rel", "")))
            if p is not None:
                before.append((p, state.read_bytes(p)))
        for f in files:
            p = safe_path(self.blog_root, str(f.get("rel", "")))
            if p is not None:
                before.append((p, state.read_bytes(p)))
        changed = import_markdown(
            self.blog_root, files, images,
            strip_image_refs=body.get("stripImageRefs") or {},
            strip_link_refs=body.get("stripLinkRefs") or {},
        )
        after = [(p, state.read_bytes(p)) for p, _ in before]
        if before:
            state.record_change(before, after, "markdown import")
            state.mark_dirty()
        self._send_json({"ok": True, "imported": changed, "files": changed})

    def _api_thumb(self, path_rel: str):
        p = self._safe_blog_path(path_rel)
        if p is None or not p.is_file():
            self._send_json({"ok": False, "error": "file not found"}, 404)
            return
        try:
            img = Image.open(p)
            img.thumbnail((180, 180))
            self._send_bytes(state.io_bytes(img.convert("RGB"), "JPEG"), "image/jpeg")
        except OSError:
            self._send_json({"ok": False, "error": "not an image"}, 400)

    def _api_file(self, path_rel: str):
        p = self._safe_blog_path(path_rel)
        if p is None or not p.is_file():
            self._send_json({"ok": False, "error": "file not found"}, 404)
            return
        ctype, _ = mimetypes.guess_type(p.name)
        self._send_bytes(p.read_bytes(), ctype or "application/octet-stream")

    def _api_upload(self):
        folder = self.headers.get("X-Folder") or ""
        name = Path(self.headers.get("X-Filename") or "").name
        replace = (self.headers.get("X-Replace") or "0") == "1"
        if not name:
            self._send_json({"ok": False, "error": "missing filename"}, 400)
            return
        d = self._safe_blog_path(folder)
        if d is None or not d.is_dir():
            self._send_json({"ok": False, "error": "invalid folder"}, 400)
            return
        body = self._read_body()
        if not body:
            self._send_json({"ok": False, "error": "empty body"}, 400)
            return
        target = d / name
        if target.exists() and not replace:
            stem, suffix = target.stem, target.suffix
            i = 2
            while (d / f"{stem}-{i}{suffix}").exists():
                i += 1
            target = d / f"{stem}-{i}{suffix}"
        before = state.snap(target)
        target.write_bytes(body)
        after = state.snap(target)
        state.record_change(before, after, "upload")
        state.mark_dirty()
        rel = target.relative_to(self.blog_root).as_posix()
        self._send_json(
            {"ok": True, "name": target.name, "path": rel, "replaced": replace, "files": state.files_list(after)}
        )

    def _api_delete_file(self, path_rel: str):
        p = self._safe_blog_path(path_rel)
        if p is None or not p.is_file():
            self._send_json({"ok": False, "error": "file not found"}, 404)
            return
        before = state.snap(p)
        p.unlink()
        after = state.snap(p)
        state.record_change(before, after, "delete")
        state.mark_dirty()
        self._send_json(
            {"ok": True, "deleted": path_rel, "files": [{"path": path_rel, "action": "deleted"}]}
        )
