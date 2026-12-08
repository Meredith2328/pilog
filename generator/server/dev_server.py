from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from generator.config import Config
from generator.server import state
from generator.server.manager_api import ManagerApiMixin
from generator.writer_bundle import bundle_writer_html


def fingerprint() -> str:
    cfg = Config.load(state.CONFIG_PATH)
    blog_root = cfg.blog_dir
    h = hashlib.sha1()

    def add(path: Path) -> None:
        if path.is_file():
            h.update(str(path).encode("utf-8"))
            h.update(str(path.stat().st_mtime_ns).encode("utf-8"))
            h.update(str(path.stat().st_size).encode("utf-8"))

    add(state.CONFIG_PATH)
    for folder in (state.ROOT / "generator", state.ROOT / "apps"):
        if folder.is_dir():
            for f in sorted(folder.rglob("*")):
                if f.is_file() and "__pycache__" not in f.parts:
                    add(f)
    if blog_root.is_dir():
        for f in sorted(blog_root.rglob("*")):
            if f.is_file() and ".git" not in f.parts:
                add(f)
    return h.hexdigest()


def watch_loop(interval: float = 1.5) -> None:
    last = fingerprint()
    state.rebuild()
    while True:
        time.sleep(interval)
        try:
            changed = state.consume_dirty() or fingerprint() != last
        except OSError:
            changed = False
        if changed:
            last = fingerprint()
            state.log("change detected, rebuilding…")
            state.rebuild()


class Handler(ManagerApiMixin, SimpleHTTPRequestHandler):
    server_version = "pilog-dev"

    def __init__(self, *args, **kwargs):
        self.cfg = Config.load(state.CONFIG_PATH)
        self.blog_root = self.cfg.blog_dir
        self.out_root = self.cfg.out_dir
        self.cache_dir = state.ROOT / ".cache" / "manager"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        super().__init__(*args, directory=str(self.out_root), **kwargs)

    def _is_local(self) -> bool:
        host = self.client_address[0] if self.client_address else ""
        return host in ("127.0.0.1", "::1", "localhost")

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, data: bytes, ctype: str):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _redirect(self, location: str):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _safe_blog_path(self, rel: str) -> Path | None:
        p = (self.blog_root / rel).resolve()
        if p == self.blog_root or p.is_relative_to(self.blog_root.resolve()):
            return p
        return None

    def _read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return b""
        return self.rfile.read(length)

    def _read_json(self):
        raw = self._read_body()
        try:
            return json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None

    def _mutating(self) -> bool:
        if not self._is_local():
            self._send_json({"ok": False, "error": "仅本机可访问（local only）"}, 403)
            return False
        return True

    def _graph_is_stale(self) -> bool:
        graph_file = self.out_root / "data" / "graph.json"
        if not graph_file.is_file():
            return True
        latest = graph_file.stat().st_mtime
        candidates = [
            state.CONFIG_PATH,
            state.ROOT / "generator" / "graph.py",
            state.ROOT / "generator" / "markdownx.py",
            state.ROOT / "generator" / "content.py",
            state.ROOT / "generator" / "config.py",
        ]
        for p in candidates:
            if p.is_file() and p.stat().st_mtime > latest:
                return True
        if self.blog_root.is_dir():
            for p in self.blog_root.rglob("*.md"):
                if p.is_file() and p.stat().st_mtime > latest:
                    return True
        return False

    def _serve_app_dir(self, base_dir: Path, rel: str) -> None:
        rel = (rel or "index.html").lstrip("/") or "index.html"
        target = (base_dir / rel).resolve()
        root_resolved = base_dir.resolve()
        if (target != root_resolved and not target.is_relative_to(root_resolved)) or not target.is_file():
            self._serve_custom_404()
            return
        ctype, _ = mimetypes.guess_type(target.name)
        if target.suffix == ".js":
            ctype = "text/javascript; charset=utf-8"
        elif target.suffix == ".css":
            ctype = "text/css; charset=utf-8"
        elif target.suffix == ".html":
            ctype = "text/html; charset=utf-8"
        with state._mutex:
            data = target.read_bytes()
        self._send_bytes(data, ctype or "application/octet-stream")

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        qsuffix = f"?{parsed.query}" if parsed.query else ""

        if path == "/manager":
            if not self._mutating():
                return
            self._redirect("/manager/" + qsuffix)
            return
        if path.startswith("/manager/"):
            if not self._mutating():
                return
            self._serve_app_dir(state.MANAGER_DIR, path[len("/manager/"):])
            return

        if path == "/write":
            self._redirect("/write/" + qsuffix)
            return
        if path.startswith("/write/"):
            self._serve_app_dir(state.WRITE_DIR, path[len("/write/"):])
            return
        if path == "/tools/write.html":
            if not (state.WRITE_DIR / "index.html").is_file():
                self._serve_custom_404()
                return
            html = bundle_writer_html(state.ROOT)
            self._send_bytes(html.encode("utf-8"), "text/html; charset=utf-8")
            return

        if path.startswith("/api/"):
            if not self._mutating():
                return
            self._api_get(path, qs)
            return

        file_path = Path(self.translate_path(path))
        if file_path.is_dir():
            if (file_path / "index.html").is_file():
                super().do_GET()
                return
            self._serve_custom_404()
            return
        if not file_path.is_file():
            self._serve_custom_404()
            return
        super().do_GET()

    def _serve_custom_404(self):
        page = self.out_root / "404.html"
        body = page.read_bytes() if page.is_file() else b"404"
        self.send_response(404)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path.startswith("/api/"):
            if not self._mutating():
                return
            self._api_post(self.path)
            return
        self._send_json({"ok": False, "error": "not found"}, 404)

    def do_DELETE(self):
        if self.path.startswith("/api/"):
            if not self._mutating():
                return
            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)
            self._api_delete(parsed.path, qs)
            return
        self._send_json({"ok": False, "error": "not found"}, 404)

    def log_message(self, fmt, *args):
        if self.path.startswith("/api/"):
            state.log(f"api {self.command} {self.path}")


def start_server(host: str = "127.0.0.1", port: int = 8000, watch: bool = False) -> None:
    if host not in ("127.0.0.1", "::1", "localhost"):
        state.log("WARNING: 非回环地址启动，/manager 与 /api 仍将拒绝非本机访问")

    cfg = Config.load(state.CONFIG_PATH)
    if not cfg.out_dir.joinpath("index.html").exists():
        state.log("first build…")
        state.rebuild()

    if watch:
        threading.Thread(target=watch_loop, daemon=True).start()
        state.log("watching for changes (Ctrl+C to stop)")

    httpd = ThreadingHTTPServer((host, port), Handler)
    url = f"http://{host}:{port}/"
    state.log(f"serving {cfg.out_dir} at {url}")
    state.log(f"WYSIWYG manager (local only): {url}manager/")
    state.log(f"mobile writer: {url}write/")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        state.log("bye")


def main() -> None:
    parser = argparse.ArgumentParser(description="pilog dev server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--watch", action="store_true", help="auto rebuild on change")
    args = parser.parse_args()
    start_server(args.host, args.port, args.watch)
