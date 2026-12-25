from __future__ import annotations

import re
import shutil
from pathlib import Path

WRITER_CSS_FILES = [
    "css/tokens.css",
    "css/views.css",
    "css/sheets.css",
]

# Topological module order for single-file offline bundling (/tools/write.html).
WRITER_JS_MODULES = [
    "js/constants.js",
    "js/utils.js",
    "js/platform.js",
    "js/diff.js",
    "js/frontmatter.js",
    "js/markdown.js",
    "js/store.js",
    "js/images.js",
    "js/connectors/history.js",
    "js/connectors/credentials.js",
    "js/connectors/hub.js",
    "js/connectors/gh-vault.js",
    "js/connectors/gh-pr.js",
    "js/connectors/registry.js",
    "js/site-preview.js",
    "js/drafts.js",
    "js/editor.js",
    "js/main.js",
]

_IMPORT_RE = re.compile(
    r'^[ \t]*import\s+(?:(?:\{[^}]*\}|\*\s+as\s+[A-Za-z0-9_$]+|[A-Za-z0-9_$]+(?:\s*,\s*\{[^}]*\})?)\s+from\s+)?["\'][^"\']+["\'];?[ \t]*\r?\n?',
    re.MULTILINE,
)
_EXPORT_DECL_RE = re.compile(
    r'^[ \t]*export\s+(?=(?:async\s+)?function\b|class\b|const\b|let\b|var\b)',
    re.MULTILINE,
)
_EXPORT_LIST_RE = re.compile(r'^[ \t]*export\s*\{[^}]*\};?[ \t]*\r?\n?', re.MULTILINE)


def _strip_module_syntax(src: str) -> str:
    src = src.replace("\r\n", "\n")
    src = _IMPORT_RE.sub("", src)
    src = _EXPORT_LIST_RE.sub("", src)
    src = _EXPORT_DECL_RE.sub("", src)
    return src.strip()


def _rewrite_base_path(html: str, base_path: str) -> str:
    prefix = (base_path or "").rstrip("/") + "/"
    if prefix != "/":
        html = html.replace('href="/css/', f'href="{prefix}css/')
    return html


def bundle_writer_html(root: Path, base_path: str = "") -> str:
    """Assemble apps/write/ into a self-contained single HTML file (/tools/write.html)."""
    src_dir = root / "apps" / "write"
    html = (src_dir / "index.html").read_text(encoding="utf-8").replace("\r\n", "\n")
    html = _rewrite_base_path(html, base_path)

    # Verify WRITER_JS_MODULES stays 1:1 with files on disk.
    on_disk = sorted(p.relative_to(src_dir).as_posix() for p in (src_dir / "js").rglob("*.js"))
    if sorted(WRITER_JS_MODULES) != on_disk:
        raise RuntimeError(
            f"WRITER_JS_MODULES out of sync with apps/write/js/: "
            f"missing={set(on_disk) - set(WRITER_JS_MODULES)}, extra={set(WRITER_JS_MODULES) - set(on_disk)}"
        )

    css_text = "\n".join(
        (src_dir / rel).read_text(encoding="utf-8").replace("\r\n", "\n")
        for rel in WRITER_CSS_FILES
    )
    js_text = "\n\n".join(
        f"/* --- {rel} --- */\n" + _strip_module_syntax((src_dir / rel).read_text(encoding="utf-8"))
        for rel in WRITER_JS_MODULES
    )

    # Replace writer stylesheet links with inline <style>
    css_links = "".join(f'<link rel="stylesheet" href="{rel}">\n' for rel in WRITER_CSS_FILES)
    if css_links not in html:
        raise RuntimeError("apps/write/index.html missing expected CSS links block")
    html = html.replace(css_links, f"<style>\n{css_text}</style>\n", 1)

    mod_tag = '<script type="module" src="js/main.js"></script>'
    if mod_tag not in html:
        raise RuntimeError("apps/write/index.html missing <script type=\"module\" src=\"js/main.js\"></script>")
    # Single-file mode does not use external module script tags, though fonts/platform stay compatible.
    safe_js = re.sub(r"</script", r"<\/script", js_text, flags=re.IGNORECASE)
    html = html.replace(
        mod_tag,
        '<script>\n(function () {\n  "use strict";\n\n' + safe_js + "\n})();\n</script>",
        1,
    )
    return html


def ship_writer(root: Path, out_root: Path, base_path: str = "") -> list[Path]:
    """Copy modular apps/write/ to out_root/write/ and also write the bundled
    single-file snapshot to out_root/tools/write.html for offline portability."""
    src_dir = root / "apps" / "write"
    if not (src_dir / "index.html").is_file():
        return []

    write_out = out_root / "write"
    if write_out.exists():
        shutil.rmtree(write_out)
    shutil.copytree(src_dir, write_out)
    index_out = write_out / "index.html"
    index_out.write_text(
        _rewrite_base_path(index_out.read_text(encoding="utf-8"), base_path),
        encoding="utf-8",
    )

    bundle_out = out_root / "tools" / "write.html"
    bundle_out.parent.mkdir(parents=True, exist_ok=True)
    bundle_out.write_text(bundle_writer_html(root, base_path), encoding="utf-8")

    written = [index_out, bundle_out]
    for p in sorted(write_out.rglob("*")):
        if p.is_file() and p != index_out:
            written.append(p)
    return written
