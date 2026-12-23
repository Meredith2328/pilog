from __future__ import annotations

from .utils import natural_key


def _section_of(node_id: str) -> str:
    parts = [p for p in node_id.split("/") if p]
    if not parts:
        return ""
    return (parts[1] if len(parts) >= 2 else "") if parts[0] == "posts" else parts[0]


def build_graph(posts: list, site_title: str) -> dict:
    """Nodes for posts + folders, links for hierarchy and references."""
    posts = [p for p in posts if not p.draft]
    nodes: dict[str, dict] = {}
    links: list[dict] = []

    # root node
    nodes[""] = {
        "id": "",
        "type": "root",
        "label": site_title or "BLOG",
        "url": "index.html",
        "section": "",
    }

    for post in posts:
        parts = post.rel.split("/") if post.rel else []
        for i in range(1, len(parts) + 1):
            folder = "/".join(parts[:i])
            if folder not in nodes:
                nodes[folder] = {
                    "id": folder,
                    "type": "dir" if i < len(parts) else "post",
                    "label": parts[i - 1] if i < len(parts) else post.title,
                    "url": None if i < len(parts) else post.url,
                    "post_url": post.url if i == len(parts) else None,
                    "tags": post.tags if i == len(parts) else [],
                    "folder": "/".join(parts[: i - 1]),
                    "section": _section_of(folder),
                }
        node = nodes[post.rel]
        node.update(
            label=post.title,
            url=post.url,
            tags=post.tags,
            highlight=post.highlight,
            date=getattr(post, "date_str", ""),
            words=int(getattr(post, "word_count", 0) or 0),
            minutes=int(getattr(post, "reading_minutes", 1) or 1),
            preview=(getattr(post, "preview_plain", "") or "").strip()[:160],
            section=_section_of(post.rel),
        )

    # hierarchy edges
    for nid, node in sorted(nodes.items(), key=lambda kv: natural_key(kv[0])):
        if nid == "":
            continue
        parent = node["folder"] if node.get("folder") is not None else ""
        if parent in nodes:
            links.append({"source": parent, "target": nid, "kind": "hierarchy"})

    # reference edges (dashed) + degree stats
    seen: set[tuple[str, str]] = set()
    out_deg: dict[str, int] = {}
    in_deg: dict[str, int] = {}
    ref_links: list[dict] = []
    for post in posts:
        for target_rel in post.refs:
            if target_rel in nodes and target_rel != post.rel:
                key = (post.rel, target_rel)
                if key not in seen:
                    seen.add(key)
                    out_deg[post.rel] = out_deg.get(post.rel, 0) + 1
                    in_deg[target_rel] = in_deg.get(target_rel, 0) + 1
                    ref_links.append(
                        {
                            "source": post.rel,
                            "target": target_rel,
                            "kind": "ref",
                            "cross": nodes[post.rel].get("folder", "") != nodes[target_rel].get("folder", ""),
                        }
                    )

    hub_ids = {nid for nid, deg in out_deg.items() if deg >= 12}
    for nid, node in nodes.items():
        if node["type"] == "post":
            node["out_deg"] = out_deg.get(nid, 0)
            node["in_deg"] = in_deg.get(nid, 0)
            node["is_hub"] = nid in hub_ids

    for rl in ref_links:
        if rl["source"] in hub_ids:
            rl["hub"] = True
        links.append(rl)

    dirs = sum(1 for n in nodes.values() if n["type"] == "dir")
    refs = sum(1 for l in links if l["kind"] == "ref")
    return {
        "nodes": sorted(nodes.values(), key=lambda n: n["id"]),
        "links": links,
        "stats": {
            "posts": len(posts),
            "dirs": dirs,
            "refs": refs,
            "hubs": len(hub_ids),
        },
    }
