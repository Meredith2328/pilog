from __future__ import annotations

import io
import re
import threading
import time
from pathlib import Path

from PIL import Image

from generator.assets import AssetMap
from generator.build import build_site
from generator.config import Config
from generator.markdownx import MarkdownContext, find_asset

ROOT = Path(__file__).resolve().parents[2]
CONFIG_PATH = ROOT / "config.json"
MANAGER_DIR = ROOT / "apps" / "manager"
WRITE_DIR = ROOT / "apps" / "write"

IMAGE_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif", ".ico"
}

_dirty = False
_mutex = threading.Lock()

# rebuild coordination: only one build at a time; concurrent callers wait for
# the in-flight build instead of starting a second one
_rebuild_cond = threading.Condition()
_building = False
_last_rebuild_duration = 0.0
_last_rebuild_ok = True
_last_rebuild_error = ""

# undo / redo stacks: {"before": [(Path, bytes|None)...], "after": [...]}
_undo: list = []
_redo: list = []


def log(msg: str) -> None:
    print(f"[pilog] {msg}", flush=True)


def mark_dirty() -> None:
    global _dirty
    _dirty = True


def consume_dirty() -> bool:
    global _dirty
    was = _dirty
    _dirty = False
    return was


def rebuild(clean: bool = False) -> float:
    t0 = time.perf_counter()
    build_site(CONFIG_PATH, clean=clean)
    return time.perf_counter() - t0


def run_rebuild() -> dict:
    """Run one rebuild at a time, letting concurrent callers share in-flight result."""
    global _building, _last_rebuild_duration, _last_rebuild_ok, _last_rebuild_error
    with _rebuild_cond:
        if _building:
            _rebuild_cond.wait()
            return {
                "ok": _last_rebuild_ok,
                "rebuilt": True,
                "duration": _last_rebuild_duration,
                "error": _last_rebuild_error or None,
                "waited": True,
            }
        _building = True
    try:
        duration = rebuild()
    except Exception as e:
        with _rebuild_cond:
            _building = False
            _last_rebuild_ok = False
            _last_rebuild_error = repr(e)
            _rebuild_cond.notify_all()
        raise
    with _rebuild_cond:
        _building = False
        _last_rebuild_duration = duration
        _last_rebuild_ok = True
        _last_rebuild_error = ""
        _rebuild_cond.notify_all()
    return {
        "ok": True,
        "rebuilt": True,
        "duration": round(duration, 2),
        "error": None,
        "waited": False,
    }


def read_bytes(p: Path):
    return p.read_bytes() if p.exists() else None


def snap(*paths: Path) -> list:
    return [(p, read_bytes(p)) for p in paths]


def record_change(before: list, after: list, label: str = "") -> None:
    _undo.append({"label": label, "before": before, "after": after})
    del _redo[:]
    if len(_undo) > 100:
        _undo.pop(0)


def apply_snapshot(snapshot: list) -> list:
    changed = []
    for p, data in snapshot:
        rel = str(p.relative_to(ROOT)).replace("\\", "/")
        if data is None:
            if p.exists():
                p.unlink()
            changed.append({"path": rel, "action": "deleted"})
        else:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
            changed.append({"path": rel, "action": "restored"})
    return changed


def pop_undo() -> dict | None:
    if not _undo:
        return None
    entry = _undo.pop()
    changed = apply_snapshot(entry["before"])
    _redo.append(entry)
    mark_dirty()
    return {"files": changed, "label": entry.get("label", "")}


def pop_redo() -> dict | None:
    if not _redo:
        return None
    entry = _redo.pop()
    changed = apply_snapshot(entry["after"])
    _undo.append(entry)
    mark_dirty()
    return {"files": changed, "label": entry.get("label", "")}


def files_list(snapshot: list) -> list:
    return [
        {"path": str(p.relative_to(ROOT)).replace("\\", "/"), "action": "modified"}
        for p, _ in snapshot
    ]


def blog_ctx() -> MarkdownContext:
    cfg = Config.load(CONFIG_PATH)
    return MarkdownContext(
        blog_root=cfg.blog_dir,
        assets=AssetMap(blog_root=cfg.blog_dir, out_root=cfg.blog_dir),
        base_path=cfg.base_path,
    )


def first_image(post) -> str | None:
    ctx = blog_ctx()
    if post.preview_image:
        found = find_asset(post.preview_image, post.src, ctx)
        if found:
            return found.relative_to(ctx.blog_root).as_posix()
    text = post.src.read_text(encoding="utf-8", errors="replace")
    for m in re.finditer(r"!\[\[([^\]|]+?)(?:\|[^\]]*)?\]\]", text):
        found = find_asset(m.group(1).strip(), post.src, ctx)
        if found:
            return found.relative_to(ctx.blog_root).as_posix()
    for m in re.finditer(r"!\[[^\]]*\]\(([^)]+)\)", text):
        cand = m.group(1).strip()
        if cand.startswith(("http", "data:")):
            continue
        p = (post.src.parent / cand).resolve()
        if p.is_file():
            return p.relative_to(ctx.blog_root).as_posix()
        p2 = (ctx.blog_root / cand).resolve()
        if p2.is_file():
            return p2.relative_to(ctx.blog_root).as_posix()
    return None


def post_payload(post) -> dict:
    return {
        "rel": post.rel,
        "url": post.url,
        "title": post.title,
        "date": post.date_str,
        "tags": post.tags,
        "folder": post.folder,
        "pin": post.pin,
        "highlight": post.highlight,
        "hidden": post.hidden,
        "feature": post.feature or "",
        "order": post.order,
        "preview": post.preview_plain[:160],
        "image": first_image(post),
        "file": post.rel + ".md",
    }


def io_bytes(img: Image.Image, fmt: str) -> bytes:
    buf = io.BytesIO()
    if fmt.upper() == "JPEG":
        img.save(buf, fmt, quality=86)
    else:
        img.save(buf, fmt)
    return buf.getvalue()
