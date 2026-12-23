/* pilog — organic pixel constellation knowledge graph
   live force-directed SVG + anti-collision halo labels +
   article preview inspector + live tag filtering +
   envelope-walking pixel snake (vanilla JS) */
(function () {
  "use strict";

  var dataEl = document.getElementById("graph-data");
  if (!dataEl) return;

  var dataRoot = dataEl.getAttribute("data-root") || "";
  var collapseThreshold = parseInt(dataEl.getAttribute("data-collapse") || "25", 10) || 25;
  var $ = function (id) { return document.getElementById(id); };

  var svg = $("graph-svg"), tip = $("graph-tip"), wrap = $("graph-wrap"),
      statsEl = $("graph-stats"), inspectorEl = $("graph-inspector"),
      searchInput = $("graph-search"), searchResultsEl = $("graph-search-results"),
      modeAllBtn = $("graph-mode-all"), modeRefsBtn = $("graph-mode-refs"),
      expandBtn = $("graph-expand-all"), collapseBtn = $("graph-collapse-all"),
      hubsBtn = $("graph-hubs"), snakeBtn = $("graph-snake"), fitBtn = $("graph-fit"),
      zoomSlider = $("graph-zoom"), loadingEl = $("site-graph-loading"),
      loadingText = $("site-graph-loading-text");
  if (!svg || !wrap) return;

  var NS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs, text) {
    var node = document.createElementNS(NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /* ---------- theme & section palette ---------- */

  function themePal() {
    var dark = document.documentElement.dataset.theme === "dark";
    return dark
      ? {
          ink: "#e4e6e9", text: "#b4b8bd", mute: "#6e737a", raise: "#26282d",
          dir: "#32353c", shadow: "#141518", hlBg: "#40361a", hlBorder: "#fdd663",
          accent: "#7cabf5",
          sections: {
            notes: { bar: "#60a5fa", soft: "#24344d" },
            courses: { bar: "#2dd4bf", soft: "#1c3836" },
            toy: { bar: "#fbbf24", soft: "#3e331b" },
            reference: { bar: "#a78bfa", soft: "#31294a" },
            _default: { bar: "#9aa0a6", soft: "#32353c" }
          }
        }
      : {
          ink: "#3c4043", text: "#5f6368", mute: "#9aa0a6", raise: "#ffffff",
          dir: "#eef0f3", shadow: "#d5d8dc", hlBg: "#fff8e1", hlBorder: "#fbbc04",
          accent: "#1a73e8",
          sections: {
            notes: { bar: "#2563eb", soft: "#e8f0fe" },
            courses: { bar: "#0d9488", soft: "#e2f5f2" },
            toy: { bar: "#d97706", soft: "#fef3db" },
            reference: { bar: "#7c3aed", soft: "#efe8fd" },
            _default: { bar: "#5f6368", soft: "#eef0f3" }
          }
        };
  }

  function sectionStyle(sec) {
    var pal = themePal();
    return (sec && pal.sections[sec]) ? pal.sections[sec] : pal.sections._default;
  }

  var defs = svgEl("defs");
  svg.appendChild(defs);

  function makeMarker(id, color) {
    var m = svgEl("marker", {
      id: id, viewBox: "0 0 10 10", refX: 8, refY: 5,
      markerWidth: 6, markerHeight: 6, orient: "auto-start-reverse"
    });
    m.appendChild(svgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill: color }));
    defs.appendChild(m);
  }
  makeMarker("arrow-solid", themePal().mute);
  makeMarker("arrow-ref", themePal().accent);

  function rebuildHaloGradients() {
    defs.querySelectorAll("radialGradient[data-halo]").forEach(function (g) { g.remove(); });
    var pal = themePal(), dark = document.documentElement.dataset.theme === "dark";
    Object.keys(pal.sections).forEach(function (key) {
      var c = pal.sections[key].bar;
      var rg = svgEl("radialGradient", { id: "halo-" + key, "data-halo": "1" });
      rg.appendChild(svgEl("stop", { offset: "0%", "stop-color": c, "stop-opacity": dark ? "0.14" : "0.095" }));
      rg.appendChild(svgEl("stop", { offset: "65%", "stop-color": c, "stop-opacity": dark ? "0.045" : "0.03" }));
      rg.appendChild(svgEl("stop", { offset: "100%", "stop-color": c, "stop-opacity": "0" }));
      defs.appendChild(rg);
    });
  }
  rebuildHaloGradients();

  var viewport = svgEl("g"), haloLayer = svgEl("g", { class: "graph-halo" }),
      envLayer = svgEl("g"), linksG = svgEl("g"), nodesG = svgEl("g");
  svg.appendChild(viewport);
  viewport.appendChild(haloLayer);
  viewport.appendChild(envLayer);
  viewport.appendChild(linksG);
  viewport.appendChild(nodesG);

  /* ---------- text measurement & deterministic PRNG ---------- */

  var measureCtx = null;
  try { measureCtx = document.createElement("canvas").getContext("2d"); } catch (e) { /* ignore */ }

  function textWidth(s, size, bold) {
    var str = String(s || ""), sz = size || 13;
    if (measureCtx) {
      measureCtx.font = (bold ? "700 " : "400 ") + sz + "px 'JetBrains Mono', Consolas, 'Courier New', monospace";
      var w = measureCtx.measureText(str).width;
      if (w > 0) return w * 1.04;
    }
    var sum = 0, scale = sz / 13;
    for (var i = 0; i < str.length; i++) {
      sum += (/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3000-\u303F]/.test(str[i]) ? 13.4 : 7.8) * scale;
    }
    return sum;
  }

  function fitLabel(s, maxW, size, bold) {
    var str = String(s || ""), dots = "...";
    if (textWidth(str, size, bold) <= maxW) return str;
    var dotsW = textWidth(dots, size, bold), out = "";
    for (var i = 0; i < str.length; i++) {
      if (textWidth(out + str[i], size, bold) + dotsW > maxW) break;
      out += str[i];
    }
    return out + dots;
  }

  function seededRand(str) {
    var h = 2166136261 >>> 0;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return function () {
      h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
      return h / 4294967296;
    };
  }

  /* ---------- state ---------- */

  var data = null, nodes = {}, links = [], hidden = {}, collapsed = {}, dirCounts = {};
  var mode = "all", hideHubs = true, activeTags = [], sectionAngles = {};
  var focusNode = null, selectedNode = null, hoveredNode = null;

  function sectionOf(n) {
    if (n.section) return n.section;
    var parts = String(n.id || "").split("/").filter(Boolean);
    return !parts.length ? "" : (parts[0] === "posts" ? (parts[1] || "") : parts[0]);
  }

  function subtreeIds(id) {
    var out = [], prefix = id ? id + "/" : "";
    Object.keys(nodes).forEach(function (nid) {
      if (nid !== id && (!prefix || nid.indexOf(prefix) === 0)) out.push(nid);
    });
    return out;
  }

  function computeDirCounts() {
    var per = {};
    Object.keys(nodes).forEach(function (id) {
      var n = nodes[id];
      if (n.type === "post" && n.folder) per[n.folder] = (per[n.folder] || 0) + 1;
    });
    dirCounts = {};
    Object.keys(per).forEach(function (folder) {
      var acc = "";
      folder.split("/").forEach(function (part) {
        acc = acc ? acc + "/" + part : part;
        dirCounts[acc] = (dirCounts[acc] || 0) + per[folder];
      });
    });
    var subdirs = {};
    Object.keys(dirCounts).forEach(function (d) {
      var p = d.lastIndexOf("/") >= 0 ? d.slice(0, d.lastIndexOf("/")) : "";
      if (p) subdirs[p] = true;
    });
    dirCounts._leaf = {};
    Object.keys(dirCounts).forEach(function (d) {
      if (d !== "_leaf" && !subdirs[d]) dirCounts._leaf[d] = true;
    });
  }

  function collapseDir(id) {
    if (collapsed[id]) return;
    collapsed[id] = true;
    subtreeIds(id).forEach(function (sid) { hidden[sid] = true; });
  }

  function expandDir(id) {
    if (!collapsed[id]) return;
    delete collapsed[id];
    var parent = nodes[id], kids = subtreeIds(id);
    kids.forEach(function (sid, idx) {
      delete hidden[sid];
      if (nodes[sid] && nodes[sid].type === "dir") delete collapsed[sid];
      if (parent && nodes[sid]) {
        var ang = (idx / Math.max(kids.length, 1)) * Math.PI * 2 + (sectionAngles[parent.section] || 0);
        var r = 65 + (idx % 3) * 28;
        nodes[sid].x = parent.x + Math.cos(ang) * r;
        nodes[sid].y = parent.y + Math.sin(ang) * r;
        nodes[sid].vx = 0;
        nodes[sid].vy = 0;
      }
    });
  }

  function isNodeVisible(id) {
    var n = nodes[id];
    if (!n) return false;
    if (mode === "refs") {
      if (n.type !== "post") return false;
      if (hideHubs && n.isHub && selectedNode !== n && focusNode !== n) return false;
      return true;
    }
    return !hidden[id];
  }

  function isLinkVisible(l) {
    if (!isNodeVisible(l.source.id) || !isNodeVisible(l.target.id)) return false;
    if (mode === "refs") {
      return l.kind === "ref" && (!hideHubs || !l.hub || selectedNode === l.source || focusNode === l.source);
    }
    if (l.kind === "ref" && hideHubs && l.hub) {
      return selectedNode === l.source || focusNode === l.source || hoveredNode === l.source;
    }
    return true;
  }

  function computeNodeSize(n) {
    if (n.type === "root") {
      var dinoW = DINO_ROWS[0].length * 2;
      n.w = Math.max(196, Math.min(340, 10 + dinoW + 8 + Math.ceil(textWidth(n.fullLabel, 14, true)) + 14));
      n.h = 40;
      n.label = fitLabel(n.fullLabel, n.w - (10 + dinoW + 20), 14, true);
      n.labelW = n.w;
      return;
    }
    if (n.type === "dir") {
      var countStr = dirCounts[n.id] ? " (" + dirCounts[n.id] + ")" : "";
      var prefix = collapsed[n.id] ? "▸ " : "▾ ";
      n.w = Math.max(108, Math.min(230, Math.ceil(textWidth(prefix + n.fullLabel + countStr, 13, true)) + 24));
      n.h = 30;
      n.label = fitLabel(n.fullLabel, n.w - Math.ceil(textWidth(prefix + countStr, 13, true)) - 18, 13, true);
      n.labelW = n.w;
      return;
    }
    var deg = n.isHub ? 6 : (n.inDeg || 0) + (n.outDeg || 0);
    var sz = deg >= 7 ? 24 : deg >= 4 ? 20 : deg >= 2 ? 17 : deg >= 1 ? 15 : 13;
    if (n.highlight) sz = Math.max(sz, 20);
    n.w = sz;
    n.h = sz;
    n.label = fitLabel(n.fullLabel, 178, 12, false);
    n.labelW = Math.ceil(textWidth(n.label, 12, false));
  }

  function recomputeAllSizes() {
    Object.keys(nodes).forEach(function (id) { computeNodeSize(nodes[id]); });
  }

  /* ---------- build & radial sector seeding ---------- */

  function build() {
    nodes = {};
    data.nodes.forEach(function (n) {
      var fullLabel = String(n.label || n.id);
      var outDeg = typeof n.out_deg === "number" ? n.out_deg : 0;
      var inDeg = typeof n.in_deg === "number" ? n.in_deg : 0;
      nodes[n.id] = {
        id: n.id, label: fullLabel, fullLabel: fullLabel, type: n.type, url: n.url,
        tags: n.tags || [], folder: n.folder || "", section: n.section || sectionOf(n),
        highlight: !!n.highlight, date: n.date || "", words: n.words || 0,
        minutes: n.minutes || 0, preview: n.preview || "",
        outDeg: outDeg, inDeg: inDeg, isHub: !!n.is_hub || outDeg >= 12,
        x: 0, y: 0, vx: 0, vy: 0, fixed: false, w: 16, h: 16, labelW: 100
      };
    });

    links = data.links.map(function (l) {
      var s = nodes[l.source], t = nodes[l.target];
      return {
        source: s, target: t, kind: l.kind,
        hub: !!l.hub || (s && s.isHub),
        cross: !!l.cross || (s && t && s.folder !== t.folder)
      };
    }).filter(function (l) { return l.source && l.target && l.source !== l.target; });

    if (!Object.keys(nodes).some(function (id) { return nodes[id].outDeg || nodes[id].inDeg; })) {
      links.forEach(function (l) {
        if (l.kind === "ref") { l.source.outDeg++; l.target.inDeg++; }
      });
      Object.keys(nodes).forEach(function (id) { if (nodes[id].outDeg >= 12) nodes[id].isHub = true; });
      links.forEach(function (l) { if (l.kind === "ref" && l.source.isHub) l.hub = true; });
    }

    computeDirCounts();
    if (data && data.stats.posts && data.stats.posts > collapseThreshold) {
      Object.keys(dirCounts).forEach(function (dir) {
        if (dir && dir !== "_leaf" && dirCounts._leaf[dir] && dirCounts[dir] >= 4) collapseDir(dir);
      });
    }
    recomputeAllSizes();
    seedPositions();
  }

  function seedPositions() {
    var secs = {};
    Object.keys(nodes).forEach(function (id) {
      var s = nodes[id].section;
      if (s) secs[s] = (secs[s] || 0) + (nodes[id].type === "post" ? 1 : 0);
    });
    var baseAngles = [-0.45, Math.PI - 0.45, 0.55, Math.PI + 0.55, -1.55, 1.55];
    sectionAngles = {};
    Object.keys(secs).sort(function (a, b) { return secs[b] - secs[a] || a.localeCompare(b); })
      .forEach(function (sec, idx, arr) {
        sectionAngles[sec] = idx < baseAngles.length ? baseAngles[idx] : (idx / Math.max(arr.length, 1)) * Math.PI * 2;
      });

    if (nodes[""]) { nodes[""].x = 0; nodes[""].y = -32; }
    if (nodes["posts"]) { nodes["posts"].x = 0; nodes["posts"].y = 32; }

    var byFolder = {};
    Object.keys(nodes).forEach(function (id) {
      if (id === "" || id === "posts") return;
      var f = nodes[id].folder || "";
      (byFolder[f] = byFolder[f] || []).push(id);
    });

    Object.keys(nodes).sort(function (a, b) {
      return a.split("/").length - b.split("/").length || a.localeCompare(b);
    }).forEach(function (id) {
      if (id === "" || id === "posts") return;
      var n = nodes[id], rng = seededRand(id), depth = id.split("/").length;
      var baseAng = sectionAngles[n.section] !== undefined ? sectionAngles[n.section] : 0;
      var siblings = byFolder[n.folder] || [id], sIdx = siblings.indexOf(id);
      var frac = siblings.length > 1 ? (sIdx / (siblings.length - 1) - 0.5) : 0;
      var parent = nodes[n.folder];
      if (depth === 2) {
        n.x = Math.cos(baseAng) * 170 + (rng() - 0.5) * 20;
        n.y = Math.sin(baseAng) * 132 + (rng() - 0.5) * 20;
      } else if (parent) {
        var ang = baseAng + frac * (n.type === "dir" ? 1.15 : 1.7) + (rng() - 0.5) * 0.3;
        var r = n.type === "dir" ? 135 : 95 + (sIdx % 3) * 24;
        n.x = parent.x + Math.cos(ang) * r;
        n.y = parent.y + Math.sin(ang) * r * 0.85;
      } else {
        var a2 = rng() * Math.PI * 2;
        n.x = Math.cos(a2) * 200;
        n.y = Math.sin(a2) * 160;
      }
      n.vx = 0;
      n.vy = 0;
    });
  }

  /* ---------- live force-directed constellation simulation ---------- */

  var sim = { alpha: 0, raf: null };

  function stepPhysics(alpha) {
    var visIds = Object.keys(nodes).filter(isNodeVisible), visCount = visIds.length;
    if (!visCount) return;
    var activeLinks = links.filter(isLinkVisible), refDeg = {};
    if (mode === "refs") {
      activeLinks.forEach(function (l) {
        refDeg[l.source.id] = (refDeg[l.source.id] || 0) + 1;
        refDeg[l.target.id] = (refDeg[l.target.id] || 0) + 1;
      });
    }

    // 1. Pairwise repulsion (visible nodes only)
    for (var i = 0; i < visCount; i++) {
      var a = nodes[visIds[i]], ma = a.type === "root" ? 2.4 : a.type === "dir" ? 1.85 : 1.0;
      for (var j = i + 1; j < visCount; j++) {
        var b = nodes[visIds[j]], mb = b.type === "root" ? 2.4 : b.type === "dir" ? 1.85 : 1.0;
        var dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = (i % 2 ? 1 : -1) * 0.8; dy = (j % 2 ? 1 : -1) * 0.8; d2 = 1.28; }
        var d = Math.sqrt(d2);
        var rep = (mode === "all" && a.type === "post" && b.type === "post" && a.folder === b.folder)
          ? 12500 : (mode === "refs" ? 22000 : 18500);
        var f = Math.min((rep * ma * mb) / Math.max(d2, 900), 38) * alpha;
        var fx = (dx / d) * f, fy = (dy / d) * f;
        if (!a.fixed) { a.vx += fx; a.vy += fy; }
        if (!b.fixed) { b.vx -= fx; b.vy -= fy; }
      }
    }

    // 2. Link springs
    activeLinks.forEach(function (l) {
      var s = l.source, t = l.target, dx = t.x - s.x, dy = t.y - s.y;
      var d = Math.max(Math.hypot(dx, dy), 1), rest, k;
      if (l.kind === "hierarchy") {
        if (s.type === "root") { rest = 96; k = 0.095; }
        else if (t.type === "dir") { rest = s.id === "posts" ? 175 : 128; k = 0.068; }
        else { rest = Math.min(138, 74 + Math.sqrt(dirCounts[s.id] || 4) * 16); k = 0.072; }
      } else if (mode === "refs") {
        rest = l.cross ? 145 : 108; k = l.cross ? 0.042 : 0.062;
      } else {
        rest = l.cross ? 160 : 88; k = l.cross ? 0.008 : 0.014;
      }
      var f = (d - rest) * k * alpha, fx = (dx / d) * f, fy = (dy / d) * f;
      if (!s.fixed) { s.vx += fx; s.vy += fy; }
      if (!t.fixed) { t.vx -= fx; t.vy -= fy; }
    });

    // 3. Soft centering & angular sector guidance (no hard wall clamping)
    visIds.forEach(function (id) {
      var n = nodes[id];
      if (n.fixed) return;
      if (mode === "all") {
        n.vx += -n.x * (n.type === "root" ? 0.032 : 0.006) * alpha;
        n.vy += -n.y * (n.type === "root" ? 0.032 : 0.011) * alpha;
        if (n.type === "dir" && n.section && sectionAngles[n.section] !== undefined) {
          var ang = sectionAngles[n.section], r = n.id.split("/").length === 2 ? 195 : 310;
          n.vx += (Math.cos(ang) * r - n.x) * 0.010 * alpha;
          n.vy += (Math.sin(ang) * r * 0.72 - n.y) * 0.010 * alpha;
        }
      } else if (refDeg[id]) {
        n.vx += -n.x * 0.010 * alpha;
        n.vy += -n.y * 0.016 * alpha;
      } else {
        var r2 = Math.max(Math.hypot(n.x, n.y * 1.25), 1), pull = (420 - r2) * 0.025 * alpha;
        n.vx += (n.x / r2) * pull;
        n.vy += (n.y / r2) * pull * 0.78;
      }
      n.vx *= 0.76; n.vy *= 0.76;
      n.x += n.vx; n.y += n.vy;
    });

    // 4. Shape-aware AABB collision separation
    for (var p = 0; p < visCount; p++) {
      var na = nodes[visIds[p]];
      for (var q = p + 1; q < visCount; q++) {
        var nb = nodes[visIds[q]];
        var bothPosts = na.type === "post" && nb.type === "post";
        var ovX = (na.w / 2 + nb.w / 2 + (bothPosts ? 36 : 26)) - Math.abs(na.x - nb.x);
        var ovY = (na.h / 2 + nb.h / 2 + (bothPosts ? 32 : 22)) - Math.abs(na.y - nb.y);
        if (ovX > 0 && ovY > 0) {
          if (ovX < ovY) {
            var sx = (na.x >= nb.x ? 1 : -1) * ovX * 0.48;
            if (!na.fixed) na.x += sx;
            if (!nb.fixed) nb.x -= sx;
          } else {
            var sy = (na.y >= nb.y ? 1 : -1) * ovY * 0.48;
            if (!na.fixed) na.y += sy;
            if (!nb.fixed) nb.y -= sy;
          }
        }
      }
    }
  }

  function warmupSim(iterations) {
    recomputeAllSizes();
    for (var i = 0; i < iterations; i++) {
      stepPhysics(Math.max(0.18, 1 - i / (iterations * 1.15)));
    }
    Object.keys(nodes).forEach(function (id) { nodes[id].vx = 0; nodes[id].vy = 0; });
  }

  function simTick() {
    if (sim.alpha <= 0.015) {
      sim.raf = null; sim.alpha = 0;
      updateLabels(); snakeDirty = true;
      return;
    }
    stepPhysics(sim.alpha);
    sim.alpha *= dragging ? 0.96 : 0.91;
    updatePositions();
    updateHalos();
    snakeDirty = true;
    sim.raf = requestAnimationFrame(simTick);
  }

  function reheat(targetAlpha) {
    sim.alpha = Math.max(sim.alpha, targetAlpha || 0.42);
    if (!sim.raf) sim.raf = requestAnimationFrame(simTick);
  }

  /* ---------- edge geometry & rendering ---------- */

  function rectEdgePoint(node, tx, ty, pad) {
    var dx = tx - node.x, dy = ty - node.y;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return { x: node.x, y: node.y };
    var hw = node.w / 2 + (pad || 0), hh = node.h / 2 + (pad || 0);
    var t = Math.min(Math.abs(dx) > 1e-6 ? hw / Math.abs(dx) : Infinity,
                     Math.abs(dy) > 1e-6 ? hh / Math.abs(dy) : Infinity);
    return { x: node.x + dx * t, y: node.y + dy * t };
  }

  function linkPathD(l) {
    var s = l.source, t = l.target;
    if (l.kind === "hierarchy") {
      var p0 = rectEdgePoint(s, t.x, t.y, 1), p1 = rectEdgePoint(t, s.x, s.y, 5);
      return "M " + p0.x.toFixed(1) + " " + p0.y.toFixed(1) + " L " + p1.x.toFixed(1) + " " + p1.y.toFixed(1);
    }
    var dx = t.x - s.x, dy = t.y - s.y, dist = Math.hypot(dx, dy) || 1;
    var bend = Math.min(64, Math.max(16, dist * 0.16)) * (s.id < t.id ? 1 : -1);
    var cx = (s.x + t.x) / 2 + (-dy / dist) * bend, cy = (s.y + t.y) / 2 + (dx / dist) * bend;
    var q0 = rectEdgePoint(s, cx, cy, 1), q1 = rectEdgePoint(t, cx, cy, 5);
    return "M " + q0.x.toFixed(1) + " " + q0.y.toFixed(1) + " Q " + cx.toFixed(1) + " " + cy.toFixed(1) + ", " + q1.x.toFixed(1) + " " + q1.y.toFixed(1);
  }

  var nodeEls = {}, linkEls = [], postLabelEls = {};
  var DINO_ROWS = [
    "....######....", "...########...", "...####.####..", "..####..####..", "..##########..",
    "..##......##..", "..##......##..", "..##......##..", ".###########..", "..####..####.."
  ];

  function dinoIcon(cell) {
    var g = svgEl("g"), fill = themePal().ink;
    for (var y = 0; y < DINO_ROWS.length; y++) {
      for (var x = 0; x < DINO_ROWS[y].length; x++) {
        if (DINO_ROWS[y][x] === "#") {
          g.appendChild(svgEl("rect", { x: x * cell, y: y * cell, width: cell, height: cell, fill: fill }));
        }
      }
    }
    return g;
  }

  function buildNodeEl(n) {
    var pal = themePal(), sec = sectionStyle(n.section);
    var g = svgEl("g", { class: "graph-node" + (selectedNode === n ? " is-selected" : ""), "data-id": n.id });

    // Pixel drop shadow inside nested <g> so :scope > rect stays exclusively the main node rect
    var shG = svgEl("g", { "pointer-events": "none" });
    shG.appendChild(svgEl("rect", { x: -n.w / 2 + 3, y: -n.h / 2 + 3, width: n.w, height: n.h, fill: pal.shadow }));
    g.appendChild(shG);

    var rect = svgEl("rect", { x: -n.w / 2, y: -n.h / 2, width: n.w, height: n.h });
    g.appendChild(rect);

    if (n.type === "root") {
      rect.setAttribute("fill", pal.raise);
      rect.setAttribute("stroke", pal.ink);
      var icon = dinoIcon(2);
      icon.setAttribute("transform", "translate(" + (-n.w / 2 + 10) + "," + (-DINO_ROWS.length + 1) + ")");
      g.appendChild(icon);
      g.appendChild(svgEl("text", {
        x: -n.w / 2 + 18 + DINO_ROWS[0].length * 2, y: 5, "font-size": 14,
        "text-anchor": "start", "font-weight": "700", fill: pal.ink
      }, n.label));
    } else if (n.type === "dir") {
      rect.setAttribute("fill", n.section ? sec.soft : pal.dir);
      rect.setAttribute("stroke", n.section ? sec.bar : pal.text);
      if (n.section) {
        var deco = svgEl("g", { "pointer-events": "none" });
        deco.appendChild(svgEl("rect", { x: -n.w / 2 + 1, y: -n.h / 2 + 1, width: 4, height: n.h - 2, fill: sec.bar }));
        g.appendChild(deco);
      }
      var label = (collapsed[n.id] ? "▸ " : "▾ ") + n.label + (dirCounts[n.id] ? " (" + dirCounts[n.id] + ")" : "");
      g.appendChild(svgEl("text", {
        x: 2, y: 4.5, "font-size": 13, "text-anchor": "middle", "font-weight": "700", fill: pal.ink
      }, label));
    } else {
      if (n.highlight) {
        rect.setAttribute("fill", pal.hlBg);
        rect.setAttribute("stroke", pal.hlBorder);
        rect.setAttribute("stroke-width", "3");
      } else {
        rect.setAttribute("fill", (n.inDeg + n.outDeg) > 0 ? sec.soft : pal.raise);
        rect.setAttribute("stroke", sec.bar);
      }
      if ((n.inDeg + n.outDeg) >= 4 || n.highlight) {
        var coreG = svgEl("g", { "pointer-events": "none" }), cs = Math.max(4, Math.round(n.w * 0.34));
        coreG.appendChild(svgEl("rect", { x: -cs / 2, y: -cs / 2, width: cs, height: cs, fill: n.highlight ? pal.hlBorder : sec.bar }));
        g.appendChild(coreG);
      }
      var pText = svgEl("text", { class: "graph-node-label", x: 0, y: n.h / 2 + 15, "text-anchor": "middle" }, n.label);
      g.appendChild(pText);
      postLabelEls[n.id] = pText;
    }
    return g;
  }

  function updateHalos() {
    haloLayer.innerHTML = "";
    var bySec = {};
    Object.keys(nodes).forEach(function (id) {
      var n = nodes[id];
      if (isNodeVisible(id) && n.section) (bySec[n.section] = bySec[n.section] || []).push(n);
    });
    var pal = themePal();
    Object.keys(bySec).forEach(function (sec) {
      var list = bySec[sec];
      if (list.length < 2) return;
      var cx = 0, cy = 0, maxR = 80;
      list.forEach(function (n) { cx += n.x; cy += n.y; });
      cx /= list.length; cy /= list.length;
      list.forEach(function (n) { maxR = Math.max(maxR, Math.hypot(n.x - cx, n.y - cy) + 45); });
      haloLayer.appendChild(svgEl("circle", {
        cx: cx.toFixed(1), cy: cy.toFixed(1), r: Math.min(340, maxR).toFixed(1),
        fill: "url(#halo-" + (pal.sections[sec] ? sec : "_default") + ")"
      }));
    });
  }

  function render() {
    linksG.innerHTML = ""; nodesG.innerHTML = "";
    nodeEls = {}; postLabelEls = {}; linkEls = [];

    links.forEach(function (l) {
      l.el = null;
      if (!isLinkVisible(l)) return;
      var cls = "graph-link" + (l.kind === "ref" ? (" ref" + (l.cross ? " is-cross" : "")) : "");
      var path = svgEl("path", { class: cls, "marker-end": l.kind === "ref" ? "url(#arrow-ref)" : "url(#arrow-solid)" });
      linksG.appendChild(path);
      l.el = path;
      linkEls.push({ el: path, link: l });
    });

    var rank = { post: 0, dir: 1, root: 2 };
    Object.keys(nodes).filter(isNodeVisible)
      .sort(function (a, b) { return (rank[nodes[a].type] || 0) - (rank[nodes[b].type] || 0); })
      .forEach(function (id) {
        var n = nodes[id], g = buildNodeEl(n);
        g.addEventListener("pointerdown", function (e) { onNodeDown(e, n); });
        g.addEventListener("pointermove", function (e) { onNodeMove(e, n); });
        g.addEventListener("pointerleave", clearHover);
        nodesG.appendChild(g);
        nodeEls[id] = g;
      });
    updatePositions();
    updateHalos();
    applyVisualState();
  }

  function updatePositions() {
    Object.keys(nodeEls).forEach(function (id) {
      var n = nodes[id];
      if (n) nodeEls[id].setAttribute("transform", "translate(" + n.x + "," + n.y + ")");
    });
    linkEls.forEach(function (item) { item.el.setAttribute("d", linkPathD(item.link)); });
  }

  /* ---------- anti-collision labels & highlight state ---------- */

  function neighborsOf(n) {
    var set = {};
    links.forEach(function (l) {
      if (!isLinkVisible(l)) return;
      if (l.source === n) set[l.target.id] = true;
      if (l.target === n) set[l.source.id] = true;
    });
    return set;
  }

  function matchesActiveTags(n) {
    if (!activeTags.length) return true;
    if (n.type !== "post") return false;
    var nt = n.tags || [];
    for (var i = 0; i < activeTags.length; i++) if (nt.indexOf(activeTags[i]) < 0) return false;
    return true;
  }

  function updateLabels() {
    var anchor = focusNode || hoveredNode, anchorNb = anchor ? neighborsOf(anchor) : null;
    var boxes = [];
    Object.keys(nodeEls).forEach(function (id) {
      var n = nodes[id], sx = n.x * zoom + ox, sy = n.y * zoom + oy;
      var pad = n.type === "post" ? 3 : 4, hw = (n.w / 2) * zoom + pad, hh = (n.h / 2) * zoom + pad;
      boxes.push([sx - hw, sy - hh, sx + hw, sy + hh, id]);
    });

    function overlaps(b, selfId) {
      for (var i = 0; i < boxes.length; i++) {
        var o = boxes[i];
        if (o[4] !== selfId && b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]) return true;
      }
      return false;
    }

    function prio(id) {
      var n = nodes[id];
      if (anchor && id === anchor.id) return 1000;
      if (anchorNb && anchorNb[id]) return 500;
      if (activeTags.length && matchesActiveTags(n)) return 400;
      return (n.highlight ? 300 : 0) + (n.inDeg + n.outDeg) * 10;
    }

    var zScale = Math.min(1.1, Math.max(0.72, zoom));
    Object.keys(postLabelEls).sort(function (a, b) { return prio(b) - prio(a) || a.localeCompare(b); })
      .forEach(function (id) {
        var n = nodes[id], el = postLabelEls[id];
        var mustShow = prio(id) >= 400;
        var sx = n.x * zoom + ox, lw = Math.max(42, n.labelW * zScale), lh = 14 * zScale;
        var cands = [
          { dy: n.h / 2 + 15, cy: (n.y + n.h / 2 + 12) * zoom + oy },
          { dy: -n.h / 2 - 7, cy: (n.y - n.h / 2 - 10) * zoom + oy }
        ];
        var chosen = null;
        for (var c = 0; c < cands.length; c++) {
          var box = [sx - lw / 2 - 2, cands[c].cy - lh / 2 - 1, sx + lw / 2 + 2, cands[c].cy + lh / 2 + 1, id];
          if (!overlaps(box, id)) { chosen = { dy: cands[c].dy, box: box }; break; }
        }
        if (chosen) {
          el.setAttribute("y", chosen.dy); el.classList.remove("is-hidden"); boxes.push(chosen.box);
        } else if (mustShow) {
          el.setAttribute("y", cands[0].dy); el.classList.remove("is-hidden");
        } else {
          el.classList.add("is-hidden");
        }
      });
  }

  function applyVisualState() {
    var anchor = focusNode || hoveredNode;
    if (anchor && isNodeVisible(anchor.id)) {
      var nb = neighborsOf(anchor), dimVal = focusNode ? "0.12" : "0.18";
      Object.keys(nodeEls).forEach(function (id) {
        nodeEls[id].style.opacity = (id === anchor.id || nb[id]) ? "1" : dimVal;
        nodeEls[id].classList.toggle("is-selected", selectedNode && selectedNode.id === id);
      });
      linkEls.forEach(function (item) {
        var active = item.link.source === anchor || item.link.target === anchor;
        item.el.style.opacity = active ? "1" : dimVal;
        item.el.classList.toggle("is-active", active);
      });
    } else if (activeTags.length) {
      var matched = {}, matchedDirs = {};
      Object.keys(nodeEls).forEach(function (id) {
        var n = nodes[id];
        if (matchesActiveTags(n)) {
          matched[id] = true;
          var acc = "";
          String(n.folder || "").split("/").filter(Boolean).forEach(function (p) {
            acc = acc ? acc + "/" + p : p; matchedDirs[acc] = true;
          });
        }
      });
      Object.keys(nodeEls).forEach(function (id) {
        nodeEls[id].style.opacity = matched[id] ? "1" : matchedDirs[id] ? "0.62" : "0.14";
        nodeEls[id].classList.toggle("is-selected", selectedNode && selectedNode.id === id);
      });
      linkEls.forEach(function (item) {
        var l = item.link;
        var lit = (matched[l.source.id] && matched[l.target.id]) ||
                  (l.kind === "hierarchy" && (matched[l.target.id] || matchedDirs[l.target.id]));
        item.el.style.opacity = lit ? "0.95" : "0.12";
        item.el.classList.toggle("is-active", l.kind === "ref" && matched[l.source.id] && matched[l.target.id]);
      });
    } else {
      Object.keys(nodeEls).forEach(function (id) {
        nodeEls[id].style.opacity = "1";
        nodeEls[id].classList.toggle("is-selected", selectedNode && selectedNode.id === id);
      });
      linkEls.forEach(function (item) {
        item.el.style.opacity = "";
        item.el.classList.remove("is-active");
      });
    }
    updateLabels();
  }

  function setNodeFocus(n) {
    if (focusNode === n) { focusNode = null; hoveredNode = null; }
    else focusNode = n;
    applyVisualState();
  }

  function clearFocus() {
    focusNode = null; selectedNode = null;
    closeInspector();
    applyVisualState();
  }

  /* ---------- article preview inspector drawer ---------- */

  function closeInspector() {
    if (!inspectorEl) return;
    inspectorEl.hidden = true;
    inspectorEl.innerHTML = "";
  }

  function openInspector(n) {
    if (!inspectorEl || !n || n.type !== "post") return;
    selectedNode = n;
    focusNode = n;
    if (n.isHub && hideHubs) render();
    else applyVisualState();

    var sec = sectionStyle(n.section), outLinks = [], inLinks = [];
    links.forEach(function (l) {
      if (l.kind !== "ref") return;
      if (l.source === n) outLinks.push(l.target);
      if (l.target === n) inLinks.push(l.source);
    });

    var meta = [n.date, n.words ? n.words + " 字" : "", n.minutes ? "约 " + n.minutes + " 分钟" : ""].filter(Boolean);
    var tagsHtml = (n.tags || []).map(function (t) {
      return '<button type="button" class="graph-insp-tag" data-insp-tag="' + escapeHtml(t) + '">#' + escapeHtml(t) + "</button>";
    }).join("");

    function relListHtml(title, list) {
      if (!list.length) return "";
      var items = list.slice(0, 12).map(function (t) {
        var dir = (t.folder || "").replace(/^posts\/?/, "");
        return '<button type="button" class="graph-insp-rel" data-jump-id="' + escapeHtml(t.id) + '">' +
          '<span class="graph-insp-rel-label">' + escapeHtml(t.fullLabel) + "</span>" +
          (dir ? '<span class="graph-insp-rel-dir">' + escapeHtml(dir) + "</span>" : "") + "</button>";
      }).join("");
      var more = list.length > 12 ? '<div class="graph-insp-empty">… 还有 ' + (list.length - 12) + " 篇</div>" : "";
      return '<div><div class="graph-insp-sec-title">' + title + " (" + list.length + ')</div><div class="graph-insp-links">' + items + "</div>" + more + "</div>";
    }

    var shortFolder = (n.folder || "").replace(/^posts\/?/, "") || "posts";
    inspectorEl.innerHTML =
      '<div class="graph-insp-head"><div>' +
        '<div class="graph-insp-kicker"><span class="graph-insp-dot" style="background:' + sec.bar + '"></span><span>' +
        escapeHtml(shortFolder) + (n.isHub ? " · 总览页" : "") + "</span></div>" +
        '<h3 class="graph-insp-title">' + escapeHtml(n.fullLabel) + "</h3></div>" +
        '<button type="button" class="graph-insp-close" aria-label="关闭预览">×</button></div>' +
      '<div class="graph-insp-body">' +
        (meta.length ? '<div class="graph-insp-meta">' + escapeHtml(meta.join(" · ")) + "</div>" : "") +
        (n.preview ? '<p class="graph-insp-preview">' + escapeHtml(n.preview) + "</p>" : "") +
        (tagsHtml ? '<div class="graph-insp-tags">' + tagsHtml + "</div>" : "") +
        relListHtml("本文引用", outLinks) + relListHtml("被谁引用", inLinks) +
        (!outLinks.length && !inLinks.length ? '<div class="graph-insp-empty">暂无站内引用关联</div>' : "") +
        '<div class="graph-insp-actions"><a class="graph-insp-open" href="' + escapeHtml(n.url ? dataRoot + n.url : "#") +
        '">阅读全文 →</a><span class="graph-insp-meta">双击节点也可直达</span></div></div>';
    inspectorEl.hidden = false;

    var rect = svg.getBoundingClientRect();
    if (rect.width >= 720) {
      var sx = n.x * zoom + ox - (n.w / 2) * zoom;
      if (sx < 336) animateTransform([zoom, ox, oy], [zoom, ox + Math.min(336 - sx + 32, rect.width * 0.35), oy], 220);
    }

    var closeBtn = inspectorEl.querySelector(".graph-insp-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", function () {
        var wasHub = selectedNode && selectedNode.isHub;
        selectedNode = null; focusNode = null; closeInspector();
        if (wasHub && hideHubs) render();
        else applyVisualState();
      });
    }
    inspectorEl.querySelectorAll("[data-jump-id]").forEach(function (btn) {
      btn.addEventListener("click", function () { jumpToNode(btn.getAttribute("data-jump-id")); });
    });
    inspectorEl.querySelectorAll("[data-insp-tag]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var tag = btn.getAttribute("data-insp-tag");
        if (window.pilogFilters && window.pilogFilters.toggleTag) window.pilogFilters.toggleTag(tag, btn);
        else setTagFilter([tag]);
      });
    });
  }

  function ensureAncestorsExpanded(id) {
    if (mode !== "all" || !nodes[id]) return false;
    var folder = nodes[id].type === "dir" ? id : nodes[id].folder, acc = "", changed = false;
    String(folder || "").split("/").filter(Boolean).forEach(function (part) {
      acc = acc ? acc + "/" + part : part;
      if (collapsed[acc]) { expandDir(acc); changed = true; }
    });
    return changed;
  }

  function jumpToNode(id) {
    var n = nodes[id];
    if (!n) return;
    var changed = mode === "all" ? ensureAncestorsExpanded(id) : (n.isHub && hideHubs);
    if (mode !== "all" && n.type !== "post") {
      setMode("all", true); ensureAncestorsExpanded(id); changed = true;
    }
    if (changed) { warmupSim(90); render(); updateStats(); snakeDirty = true; }
    if (n.type === "post") openInspector(n);
    else { selectedNode = null; closeInspector(); focusNode = n; applyVisualState(); }
    var rect = svg.getBoundingClientRect();
    var leftOff = (!inspectorEl || inspectorEl.hidden || rect.width < 720) ? 0 : 160;
    var z = Math.max(0.95, Math.min(1.45, zoom < 0.85 ? 1.15 : zoom));
    animateTransform([zoom, ox, oy], [z, (rect.width + leftOff) / 2 - n.x * z, rect.height / 2 - n.y * z], 320);
    snakeDirty = true;
  }

  /* ---------- interaction ---------- */

  var zoom = 1, ox = 0, oy = 0, dragging = null, moved = false, panning = false;
  var lastClickId = null, lastClickTime = 0, activeDragCleanup = null;

  function applyTransform() {
    viewport.setAttribute("transform", "translate(" + ox + "," + oy + ") scale(" + zoom + ")");
    if (zoomSlider) zoomSlider.value = String(Math.round(zoom * 100));
    updateLabels();
  }

  function toSvg(cx, cy) {
    var rect = svg.getBoundingClientRect();
    return { x: (cx - rect.left - ox) / zoom, y: (cy - rect.top - oy) / zoom };
  }

  function onNodeDown(e, n) {
    e.stopPropagation();
    e.preventDefault();
    if (activeDragCleanup) activeDragCleanup();
    dragging = n; n.fixed = true; moved = false;
    var startX = e.clientX, startY = e.clientY, originX = n.x, originY = n.y;
    var originPt = toSvg(startX, startY), applied = false, longPressed = false;
    var longPressTimer = setTimeout(function () {
      longPressTimer = null; longPressed = true; setNodeFocus(n);
    }, 500);

    var move = function (ev) {
      if (dragging !== n) return;
      var dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
      if (longPressTimer && dist > 6) { clearTimeout(longPressTimer); longPressTimer = null; }
      if (!applied && dist < 4) return;
      var pt = toSvg(ev.clientX, ev.clientY);
      n.x = originX + (pt.x - originPt.x);
      n.y = originY + (pt.y - originPt.y);
      n.vx = 0; n.vy = 0; applied = true; moved = true;
      reheat(0.32); updatePositions(); snakeDirty = true;
    };

    var cleanup = function () {
      if (dragging === n) dragging = null;
      n.fixed = false;
      svg.removeEventListener("pointermove", move);
      document.removeEventListener("pointermove", move);
      svg.removeEventListener("pointerup", up);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
      if (activeDragCleanup === cleanup) activeDragCleanup = null;
    };

    var up = function () {
      cleanup();
      if (moved || longPressed) return;
      if (n.type === "dir") toggleDir(n.id);
      else if (n.type === "root") toggleAll();
      else if (n.type === "post") {
        var now = Date.now();
        if (lastClickId === n.id && now - lastClickTime < 360 && n.url) {
          window.location.href = dataRoot + n.url;
          return;
        }
        lastClickId = n.id; lastClickTime = now;
        openInspector(n);
      }
    };

    activeDragCleanup = cleanup;
    svg.addEventListener("pointermove", move);
    document.addEventListener("pointermove", move);
    svg.addEventListener("pointerup", up);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
  }

  function showTip(e, n) {
    var tags = (n.tags && n.tags.length) ? n.tags.join(" · ") : (n.folder || "根目录");
    var kind = n.type === "post" ? "文章" : n.type === "dir" ? "目录" : "根";
    var deg = n.type === "post" && (n.inDeg || n.outDeg) ? " · 出链 " + n.outDeg + " / 入链 " + n.inDeg : "";
    tip.innerHTML = "<b>" + escapeHtml(n.fullLabel) + "</b><span>" + escapeHtml(kind + " · " + tags + deg) + "</span>";
    tip.hidden = false;
    var r = wrap.getBoundingClientRect();
    tip.style.left = Math.min(e.clientX - r.left + 14, r.width - 240) + "px";
    tip.style.top = Math.min(e.clientY - r.top + 14, r.height - 76) + "px";
  }

  function clearHover() {
    tip.hidden = true;
    if (!hoveredNode) return;
    var wasHub = hoveredNode.isHub;
    hoveredNode = null;
    if (wasHub && hideHubs && mode === "all" && selectedNode !== wasHub) render();
    else applyVisualState();
  }

  function onNodeMove(e, n) {
    if (dragging === n) return;
    showTip(e, n);
    if (hoveredNode !== n) {
      hoveredNode = n;
      if (!focusNode) applyVisualState();
    }
  }

  svg.addEventListener("pointerdown", function (e) {
    if (e.target !== svg && e.target !== linksG && e.target !== envLayer && e.target !== haloLayer) return;
    cancelFlashAnim();
    var hadHub = selectedNode && selectedNode.isHub;
    clearFocus();
    if (hadHub && hideHubs) render();
    e.preventDefault();
    panning = true; moved = false;
    var last = { x: e.clientX, y: e.clientY };
    var move = function (ev) {
      if (!panning) return;
      ox += ev.clientX - last.x; oy += ev.clientY - last.y;
      last.x = ev.clientX; last.y = ev.clientY;
      applyTransform();
    };
    var up = function () {
      panning = false;
      svg.removeEventListener("pointermove", move);
      svg.removeEventListener("pointerup", up);
    };
    svg.addEventListener("pointermove", move);
    svg.addEventListener("pointerup", up);
  });

  svg.addEventListener("wheel", function (e) {
    cancelFlashAnim();
    e.preventDefault();
    var rect = svg.getBoundingClientRect();
    var mx = e.clientX - rect.left, my = e.clientY - rect.top;
    var nextZ = Math.min(3, Math.max(0.25, zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    var f = nextZ / zoom;
    zoom = nextZ; ox = mx - (mx - ox) * f; oy = my - (my - oy) * f;
    applyTransform(); snakeDirty = true;
  }, { passive: false });

  /* ---------- collapse / expand / mode / search / controls ---------- */

  function expandAll() {
    if (mode === "refs") setMode("all", true);
    collapsed = {}; hidden = {};
    warmupSim(160); render(); updateStats(); fitView(true); snakeDirty = true;
  }

  function collapseAll() {
    if (mode === "refs") setMode("all", true);
    Object.keys(nodes).forEach(function (id) { if (nodes[id].type === "dir") collapseDir(id); });
    warmupSim(120); render(); updateStats(); fitView(true); snakeDirty = true;
  }

  function toggleDir(id) {
    var anchor = nodes[id], oldX = anchor ? anchor.x : 0, oldY = anchor ? anchor.y : 0;
    if (collapsed[id]) expandDir(id);
    else collapseDir(id);
    if (anchor) anchor.fixed = true;
    warmupSim(70);
    if (anchor) {
      var dx = oldX - anchor.x, dy = oldY - anchor.y;
      Object.keys(nodes).forEach(function (nid) { nodes[nid].x += dx; nodes[nid].y += dy; });
      anchor.fixed = false;
    }
    render(); updateStats(); snakeDirty = true;
  }

  function toggleAll() {
    if (Object.keys(hidden).length) expandAll();
    else collapseAll();
  }

  function setMode(nextMode, silent) {
    if ((nextMode !== "all" && nextMode !== "refs") || (mode === nextMode && !silent)) return;
    mode = nextMode;
    if (modeAllBtn) { modeAllBtn.classList.toggle("is-on", mode === "all"); modeAllBtn.setAttribute("aria-selected", String(mode === "all")); }
    if (modeRefsBtn) { modeRefsBtn.classList.toggle("is-on", mode === "refs"); modeRefsBtn.setAttribute("aria-selected", String(mode === "refs")); }
    if (expandBtn) expandBtn.hidden = (mode === "refs");
    if (collapseBtn) collapseBtn.hidden = (mode === "refs");
    if (!silent && data) {
      if (selectedNode && !isNodeVisible(selectedNode.id)) { selectedNode = null; focusNode = null; closeInspector(); }
      warmupSim(200); render(); updateStats(); fitView(true); snakeDirty = true;
    }
  }

  function toggleHubs() {
    hideHubs = !hideHubs;
    if (hubsBtn) { hubsBtn.classList.toggle("is-on", hideHubs); hubsBtn.textContent = hideHubs ? "过滤总览" : "含总览页"; }
    if (!data) return;
    if (mode === "refs") warmupSim(150);
    render(); updateStats();
    if (mode === "refs") fitView(true);
    snakeDirty = true;
  }

  function closeSearchResults() {
    if (searchResultsEl) { searchResultsEl.hidden = true; searchResultsEl.innerHTML = ""; }
  }

  if (searchInput && searchResultsEl) {
    searchInput.addEventListener("input", function () {
      if (!data) return;
      var q = searchInput.value.trim().toLowerCase();
      if (!q) { closeSearchResults(); return; }
      var hits = Object.keys(nodes).map(function (id) { return nodes[id]; }).filter(function (n) {
        return n.type !== "root" && (n.fullLabel + " " + n.id + " " + (n.tags || []).join(" ")).toLowerCase().indexOf(q) >= 0;
      }).sort(function (a, b) {
        var ai = a.fullLabel.toLowerCase().indexOf(q) >= 0 ? 0 : 1;
        var bi = b.fullLabel.toLowerCase().indexOf(q) >= 0 ? 0 : 1;
        return ai - bi || (a.type === b.type ? a.fullLabel.localeCompare(b.fullLabel, "zh-CN") : (a.type === "post" ? -1 : 1));
      }).slice(0, 8);
      searchResultsEl.innerHTML = hits.length
        ? hits.map(function (n, idx) {
            var meta = n.type === "dir" ? "目录" : (n.folder || "").replace(/^posts\/?/, "");
            return '<button type="button" class="graph-search-item' + (idx === 0 ? " is-active" : "") + '" data-search-id="' + escapeHtml(n.id) + '">' +
              '<span class="graph-search-item-title">' + escapeHtml(n.fullLabel) + '</span><span class="graph-search-item-meta">' + escapeHtml(meta) + "</span></button>";
          }).join("")
        : '<div class="graph-search-item"><span class="graph-insp-empty">没有匹配的节点</span></div>';
      searchResultsEl.hidden = false;
      searchResultsEl.querySelectorAll("[data-search-id]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = btn.getAttribute("data-search-id");
          closeSearchResults(); searchInput.value = ""; jumpToNode(id);
        });
      });
    });
    searchInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        var first = searchResultsEl.querySelector("[data-search-id]");
        if (first) { e.preventDefault(); first.click(); }
      } else if (e.key === "Escape") { searchInput.value = ""; closeSearchResults(); }
    });
    document.addEventListener("click", function (e) {
      if (!searchResultsEl.hidden && !e.target.closest(".graph-search-box")) closeSearchResults();
    });
  }

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && (focusNode || selectedNode)) {
      var wasHub = selectedNode && selectedNode.isHub;
      clearFocus();
      if (wasHub && hideHubs) render();
    }
  });

  function zoomTo(nextZ) {
    cancelFlashAnim();
    var rect = svg.getBoundingClientRect(), z = Math.min(3, Math.max(0.25, nextZ)), f = z / zoom;
    ox = rect.width / 2 - (rect.width / 2 - ox) * f;
    oy = rect.height / 2 - (rect.height / 2 - oy) * f;
    zoom = z; applyTransform(); snakeDirty = true;
  }

  function fitBBox(minX, minY, maxX, maxY, pad, minZ, maxZ, dur) {
    var rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    var z = Math.min(maxZ, Math.max(minZ, Math.min(
      Math.max(200, rect.width - 44) / Math.max(1, maxX - minX + pad * 2),
      Math.max(200, rect.height - 52) / Math.max(1, maxY - minY + pad * 2)
    )));
    var tx = rect.width / 2 - ((minX + maxX) / 2) * z, ty = rect.height / 2 - ((minY + maxY) / 2) * z;
    if (dur && dur > 0) animateTransform([zoom, ox, oy], [z, tx, ty], dur);
    else { cancelFlashAnim(); zoom = z; ox = tx; oy = ty; applyTransform(); }
    snakeDirty = true;
  }

  function visibleBBox(includeSnake) {
    var xs = [], ys = [];
    Object.keys(nodes).forEach(function (id) {
      if (!isNodeVisible(id)) return;
      var n = nodes[id], hw = n.type === "post" ? Math.max(n.w / 2, 46) : n.w / 2;
      xs.push(n.x - hw, n.x + hw);
      ys.push(n.y - n.h / 2, n.y + n.h / 2 + (n.type === "post" ? 22 : 0));
    });
    if (includeSnake && snakeCfg.enabled && snakeState.body.length) {
      snakeState.body.forEach(function (p) { xs.push(p.x - 10, p.x + 10); ys.push(p.y - 10, p.y + 10); });
    }
    return xs.length ? { minX: Math.min.apply(null, xs), minY: Math.min.apply(null, ys), maxX: Math.max.apply(null, xs), maxY: Math.max.apply(null, ys) } : null;
  }

  function fitView(animated) {
    var b = visibleBBox(true);
    if (b) fitBBox(b.minX, b.minY, b.maxX, b.maxY, 58, 0.25, 1.4, animated ? 260 : 0);
  }

  function recenterView() {
    var b = data ? visibleBBox(false) : null;
    if (b) fitBBox(b.minX, b.minY, b.maxX, b.maxY, 58, 0.25, 1.45, 280);
  }

  var hold = { raf: null, fn: null, last: 0 };
  function stopHold() { if (hold.raf != null) cancelAnimationFrame(hold.raf); hold.raf = null; hold.fn = null; }
  function holdTick(ts) {
    if (!hold.fn) return;
    hold.fn(Math.min(120, ts - hold.last) / 1000);
    hold.last = ts;
    hold.raf = requestAnimationFrame(holdTick);
  }
  function bindHoldBtn(el, fn) {
    if (!el) return;
    el.addEventListener("pointerdown", function (e) {
      e.preventDefault(); stopHold(); hold.fn = fn; hold.last = performance.now(); fn(0);
      hold.raf = requestAnimationFrame(holdTick);
    });
    ["pointerup", "pointercancel", "pointerleave"].forEach(function (ev) {
      el.addEventListener(ev, function () { if (hold.fn === fn) stopHold(); });
    });
    el.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fn(0); }
    });
  }
  function panHandler(dx, dy) {
    return function (dt) {
      var w = svg.getBoundingClientRect().width, step = dt > 0 ? Math.max(320, w * 0.85) * dt : w * 0.15;
      ox -= dx * step; oy -= dy * step; applyTransform();
    };
  }
  function zoomHandler(f) {
    return function (dt) { zoomTo(zoom * (dt > 0 ? Math.pow(f, dt * 2) : f)); };
  }

  bindHoldBtn($("graph-zoom-in"), zoomHandler(1.25));
  bindHoldBtn($("graph-zoom-out"), zoomHandler(1 / 1.25));
  bindHoldBtn($("graph-pan-up"), panHandler(0, -1));
  bindHoldBtn($("graph-pan-down"), panHandler(0, 1));
  bindHoldBtn($("graph-pan-left"), panHandler(-1, 0));
  bindHoldBtn($("graph-pan-right"), panHandler(1, 0));

  if (zoomSlider) zoomSlider.addEventListener("input", function () { zoomTo((parseFloat(zoomSlider.value) || 100) / 100); });
  var recenterBtn = $("graph-recenter");
  if (recenterBtn) {
    recenterBtn.addEventListener("click", recenterView);
    recenterBtn.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); recenterView(); } });
  }
  if (modeAllBtn) modeAllBtn.addEventListener("click", function () { setMode("all"); });
  if (modeRefsBtn) modeRefsBtn.addEventListener("click", function () { setMode("refs"); });
  if (expandBtn) expandBtn.addEventListener("click", expandAll);
  if (collapseBtn) collapseBtn.addEventListener("click", collapseAll);
  if (hubsBtn) hubsBtn.addEventListener("click", toggleHubs);
  if (fitBtn) fitBtn.addEventListener("click", function () { fitView(true); });

  function updateStats() {
    if (!statsEl || !data) return;
    var visRefs = links.filter(function (l) { return l.kind === "ref" && isLinkVisible(l); }).length;
    var folded = mode === "all" ? Object.keys(hidden).length : 0;
    var hubs = Object.keys(nodes).filter(function (id) { return nodes[id].isHub; }).length;
    var parts = [
      data.stats.posts + " 篇文章", data.stats.dirs + " 个主题",
      (hideHubs && hubs ? visRefs + "/" + data.stats.refs : data.stats.refs) + " 条引用"
    ];
    if (folded) parts.push("已折叠 " + folded + " 个节点");
    if (hideHubs && hubs) parts.push("已过滤 " + hubs + " 篇总览页");
    if (activeTags.length) {
      parts.push("标签匹配 " + Object.keys(nodes).filter(function (id) { return matchesActiveTags(nodes[id]); }).length + " 篇");
    }
    statsEl.textContent = parts.join(" · ");
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ---------- tag filter & nav folder highlight ---------- */

  function setTagFilter(tags) {
    activeTags = Array.isArray(tags) ? tags.slice() : [];
    if (!data) return 0;
    if (!activeTags.length) { applyVisualState(); updateStats(); return 0; }
    var matchedIds = [], changed = false;
    Object.keys(nodes).forEach(function (id) {
      if (matchesActiveTags(nodes[id])) {
        matchedIds.push(id);
        if (mode === "all" && ensureAncestorsExpanded(id)) changed = true;
      }
    });
    if (changed) { warmupSim(90); render(); snakeDirty = true; }
    else applyVisualState();
    updateStats();
    if (matchedIds.length) {
      var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      matchedIds.forEach(function (id) {
        if (!isNodeVisible(id)) return;
        var n = nodes[id];
        minX = Math.min(minX, n.x - 60); minY = Math.min(minY, n.y - 30);
        maxX = Math.max(maxX, n.x + 60); maxY = Math.max(maxY, n.y + 40);
      });
      if (minX < Infinity) fitBBox(minX, minY, maxX, maxY, 64, 0.4, 1.5, 320);
    }
    return matchedIds.length;
  }

  var flashAnim = null, pendingHighlight = null;
  function cancelFlashAnim() {
    if (!flashAnim) return;
    if (flashAnim.raf) cancelAnimationFrame(flashAnim.raf);
    flashAnim = null;
  }

  function animateTransform(from, to, dur, done) {
    cancelFlashAnim();
    var t0 = null;
    function frame(ts) {
      if (t0 === null) t0 = ts;
      var k = Math.min(1, (ts - t0) / dur);
      var e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      zoom = from[0] + (to[0] - from[0]) * e;
      ox = from[1] + (to[1] - from[1]) * e;
      oy = from[2] + (to[2] - from[2]) * e;
      applyTransform();
      if (k < 1) flashAnim.raf = requestAnimationFrame(frame);
      else { flashAnim = null; if (done) done(); }
    }
    flashAnim = { raf: requestAnimationFrame(frame) };
  }

  function highlightFolder(folder) {
    if (!data) { pendingHighlight = folder; return; }
    pendingHighlight = null;
    if (mode !== "all") setMode("all", true);
    var acc = "", changed = false;
    String(folder).split("/").filter(Boolean).forEach(function (part) {
      acc = acc ? acc + "/" + part : part;
      if (collapsed[acc]) { expandDir(acc); changed = true; }
    });
    if (changed) { warmupSim(90); render(); updateStats(); snakeDirty = true; }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, found = false;
    Object.keys(nodes).forEach(function (id) {
      if (!isNodeVisible(id) || (id !== folder && id.indexOf(folder + "/") !== 0)) return;
      var n = nodes[id], hw = n.type === "post" ? Math.max(n.w / 2, 42) : n.w / 2;
      found = true;
      minX = Math.min(minX, n.x - hw); minY = Math.min(minY, n.y - n.h / 2);
      maxX = Math.max(maxX, n.x + hw); maxY = Math.max(maxY, n.y + n.h / 2 + (n.type === "post" ? 18 : 0));
    });
    if (!found) return;
    var pad = 34, flash = svgEl("rect", {
      class: "graph-flash", x: minX - pad, y: minY - pad,
      width: maxX - minX + pad * 2, height: maxY - minY + pad * 2
    });
    envLayer.appendChild(flash);
    flash.addEventListener("animationend", function () { flash.remove(); });
    fitBBox(minX, minY, maxX, maxY, 46, 0.35, 1.8, 320);
  }

  /* ============================================================
     envelope snake (convex hull dotted track + pixel snake)
     ============================================================ */

  var snakeCfg = { enabled: true, speed: 1.7, gap: 30, segLen: 15, segCount: 9, headSize: 13, bodySize: 9 };
  var snakeState = { t: 0, path: null, body: [] }, snakeDirty = true, rafId = null;
  var envPoly = svgEl("polyline", { class: "graph-env", fill: "none" });
  var snakeGroup = svgEl("g", { class: "graph-snake" });
  envLayer.appendChild(envPoly);
  envLayer.appendChild(snakeGroup);

  function convexHull(points) {
    if (points.length < 3) return points.slice();
    var pts = points.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
    var lower = [], upper = [], i;
    for (i = 0; i < pts.length; i++) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pts[i]) <= 0) lower.pop();
      lower.push(pts[i]);
    }
    for (i = pts.length - 1; i >= 0; i--) {
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 0) upper.pop();
      upper.push(pts[i]);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper);
  }

  function offsetPolygon(hull, dist) {
    var n = hull.length, i;
    if (n < 3) {
      var xs = hull.map(function (p) { return p[0]; }), ys = hull.map(function (p) { return p[1]; });
      return [
        [Math.min.apply(null, xs) - dist, Math.min.apply(null, ys) - dist],
        [Math.max.apply(null, xs) + dist, Math.min.apply(null, ys) - dist],
        [Math.max.apply(null, xs) + dist, Math.max.apply(null, ys) + dist],
        [Math.min.apply(null, xs) - dist, Math.max.apply(null, ys) + dist]
      ];
    }
    var cx = 0, cy = 0, edges = [], out = [];
    for (i = 0; i < n; i++) { cx += hull[i][0]; cy += hull[i][1]; }
    cx /= n; cy /= n;
    for (i = 0; i < n; i++) {
      var a = hull[i], b = hull[(i + 1) % n], dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
      dx /= len; dy /= len;
      var nx = -dy, ny = dx;
      if ((a[0] - cx) * nx + (a[1] - cy) * ny < 0) { nx = -nx; ny = -ny; }
      edges.push({ px: a[0] + nx * dist, py: a[1] + ny * dist, dx: dx, dy: dy });
    }
    for (i = 0; i < n; i++) {
      var e1 = edges[i], e0 = edges[(i - 1 + n) % n], den = e0.dx * e1.dy - e0.dy * e1.dx;
      if (Math.abs(den) < 1e-9) out.push([(e0.px + e1.px) / 2, (e0.py + e1.py) / 2]);
      else {
        var t = ((e1.px - e0.px) * e1.dy - (e1.py - e0.py) * e1.dx) / den;
        out.push([e0.px + t * e0.dx, e0.py + t * e0.dy]);
      }
    }
    return out;
  }

  function buildEnvelope() {
    var corners = [];
    Object.keys(nodes).forEach(function (id) {
      if (!isNodeVisible(id)) return;
      var n = nodes[id], hw = n.w / 2, hh = n.h / 2, eb = n.type === "post" ? 18 : 0;
      corners.push([n.x - hw, n.y - hh], [n.x + hw, n.y - hh], [n.x + hw, n.y + hh + eb], [n.x - hw, n.y + hh + eb]);
    });
    if (!corners.length) { snakeState.path = null; return; }
    var offset = offsetPolygon(convexHull(corners), Math.max(30, snakeCfg.gap / Math.max(zoom, 0.25)));
    var total = 0, segs = [];
    for (var i = 0; i < offset.length; i++) {
      var a = offset[i], b = offset[(i + 1) % offset.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      segs.push({ a: a, b: b, len: len }); total += len;
    }
    var count = Math.max(8, Math.floor(total / 15)), pts = [];
    if (total < 60) pts = offset.map(function (p) { return [p[0], p[1]]; });
    else {
      for (var k = 0; k <= count; k++) {
        var d = (k * total) / count, acc = 0, seg = segs[segs.length - 1];
        for (var j = 0; j < segs.length; j++) {
          if (acc + segs[j].len >= d || j === segs.length - 1) { seg = segs[j]; break; }
          acc += segs[j].len;
        }
        var tt = seg.len ? Math.max(0, Math.min(1, (d - acc) / seg.len)) : 0;
        pts.push([seg.a[0] + (seg.b[0] - seg.a[0]) * tt, seg.a[1] + (seg.b[1] - seg.a[1]) * tt]);
      }
    }
    snakeState.path = { pts: pts, total: total };
    snakeState.t = snakeState.t % (total || 1);
    envPoly.setAttribute("points", pts.map(function (p) { return p[0].toFixed(1) + "," + p[1].toFixed(1); }).join(" "));
    envPoly.setAttribute("display", snakeCfg.enabled ? "" : "none");
  }

  function pathPoint(t) {
    var path = snakeState.path;
    if (!path || !path.pts.length) return { x: 0, y: 0 };
    var pts = path.pts, total = path.total;
    t = ((t % total) + total) % total;
    for (var i = 0; i < pts.length - 1; i++) {
      var a = pts[i], b = pts[i + 1], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (t <= len) {
        var f = len ? t / len : 0;
        return { x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f };
      }
      t -= len;
    }
    return { x: pts[0][0], y: pts[0][1] };
  }

  function avoidForce(p, gap, strength) {
    var fx = 0, fy = 0;
    Object.keys(nodes).forEach(function (id) {
      if (!isNodeVisible(id)) return;
      var n = nodes[id], hw = n.w / 2, hh = n.h / 2;
      if (p.x < n.x - hw - gap || p.x > n.x + hw + gap || p.y < n.y - hh - gap || p.y > n.y + hh + gap) return;
      var dx = p.x - Math.max(n.x - hw, Math.min(p.x, n.x + hw));
      var dy = p.y - Math.max(n.y - hh, Math.min(p.y, n.y + hh));
      var d = Math.hypot(dx, dy);
      if (d < 1e-6) {
        var l = p.x - (n.x - hw), r = (n.x + hw) - p.x, t = p.y - (n.y - hh), b = (n.y + hh) - p.y;
        var m = Math.min(l, r, t, b);
        if (m === l) fx -= gap; else if (m === r) fx += gap; else if (m === t) fy -= gap; else fy += gap;
      } else {
        var push = (gap - d) * strength;
        fx += (dx / d) * push; fy += (dy / d) * push;
      }
    });
    return { x: fx, y: fy };
  }

  function stepSnake() {
    if (!snakeState.path) return;
    var gap = Math.max(28, snakeCfg.gap / Math.max(zoom, 0.25));
    snakeState.t = (snakeState.t + snakeCfg.speed / Math.max(zoom, 0.4)) % (snakeState.path.total || 1);
    var base = pathPoint(snakeState.t), av = avoidForce(base, gap, 0.55);
    var target = { x: base.x + av.x, y: base.y + av.y }, prevH = snakeState.body[0] || target;
    var head = { x: prevH.x + (target.x - prevH.x) * 0.42, y: prevH.y + (target.y - prevH.y) * 0.42 };
    var segLen = snakeCfg.segLen / Math.max(zoom, 0.5), pts = [head];
    for (var i = 1; i < snakeCfg.segCount; i++) {
      var cur = snakeState.body[i] || { x: head.x, y: head.y }, prev = pts[i - 1];
      var dx = cur.x - prev.x, dy = cur.y - prev.y, d = Math.hypot(dx, dy) || 1, k = (d - segLen) / d;
      cur.x -= dx * k; cur.y -= dy * k;
      var bav = avoidForce(cur, gap * 0.85, 0.4);
      cur.x += bav.x; cur.y += bav.y;
      pts.push(cur);
    }
    snakeState.body = pts;
    drawSnake();
  }

  function drawSnake() {
    while (snakeGroup.firstChild) snakeGroup.removeChild(snakeGroup.firstChild);
    var body = snakeState.body;
    if (!body.length) return;
    var pal = themePal(), scale = 1 / Math.max(zoom, 0.5);
    for (var i = 0; i < body.length; i++) {
      var p = body[i], size = (i === 0 ? snakeCfg.headSize : snakeCfg.bodySize) * scale;
      snakeGroup.appendChild(svgEl("rect", {
        x: Math.round(p.x - size / 2), y: Math.round(p.y - size / 2),
        width: Math.round(size), height: Math.round(size),
        fill: i === 0 ? pal.accent : (i % 3 === 0 ? pal.text : pal.ink)
      }));
      if (i === 0 && body[1]) {
        var dx = p.x - body[1].x, dy = p.y - body[1].y, d = Math.hypot(dx, dy) || 1;
        var es = Math.max(3, Math.round(3 * scale));
        snakeGroup.appendChild(svgEl("rect", {
          x: Math.round(p.x + (dx / d) * size * 0.28 - es / 2),
          y: Math.round(p.y + (dy / d) * size * 0.28 - es / 2),
          width: es, height: es, fill: pal.raise
        }));
      }
    }
  }

  function loop() {
    if (!snakeCfg.enabled) return;
    if (snakeDirty) { snakeDirty = false; buildEnvelope(); }
    stepSnake();
    rafId = requestAnimationFrame(loop);
  }

  function toggleSnake(force) {
    var on = force !== undefined ? force : !snakeCfg.enabled;
    snakeCfg.enabled = on;
    if (snakeBtn) { snakeBtn.textContent = on ? "贪吃蛇 开" : "贪吃蛇 关"; snakeBtn.classList.toggle("is-on", on); }
    envLayer.setAttribute("display", on ? "" : "none");
    try { localStorage.setItem("pilog.graph.snake", on ? "1" : "0"); } catch (e) { /* ignore */ }
    if (on) { snakeDirty = true; if (rafId == null) rafId = requestAnimationFrame(loop); }
    else {
      if (rafId != null) { cancelAnimationFrame(rafId); rafId = null; }
      while (snakeGroup.firstChild) snakeGroup.removeChild(snakeGroup.firstChild);
      envPoly.setAttribute("display", "none");
    }
  }
  if (snakeBtn) snakeBtn.addEventListener("click", function () { toggleSnake(); });
  try { if (localStorage.getItem("pilog.graph.snake") === "0") toggleSnake(false); } catch (e) { /* ignore */ }

  /* ---------- boot ---------- */

  function setLoading(on, msg) {
    if (!loadingEl) return;
    loadingEl.hidden = !on;
    if (msg && loadingText) loadingText.textContent = msg;
  }

  function run() {
    build(); warmupSim(240); render(); updateStats(); fitView(false);
    if (snakeCfg.enabled) { snakeDirty = true; if (rafId == null) rafId = requestAnimationFrame(loop); }
  }

  window.pilogGraph = {
    started: false,
    start: function () {
      if (this.started) return;
      this.started = true;
      setLoading(true, "加载图谱中…");
      var self = this;
      fetch(dataRoot + "data/graph.json")
        .then(function (r) { return r.json(); })
        .then(function (d) {
          data = d; run(); setLoading(false);
          if (pendingHighlight) { var f = pendingHighlight; pendingHighlight = null; highlightFolder(f); }
          if (activeTags.length) setTagFilter(activeTags);
        })
        .catch(function () { self.started = false; setLoading(true, "图谱加载失败，请刷新重试"); });
    },
    reload: function () {
      setLoading(true, "刷新图谱…");
      return fetch(dataRoot + "data/graph.json")
        .then(function (r) { return r.json(); })
        .then(function (d) {
          data = d; hidden = {}; collapsed = {}; focusNode = null; selectedNode = null; closeInspector();
          run(); setLoading(false);
        })
        .catch(function () { setLoading(false); });
    },
    highlightFolder: highlightFolder,
    setTagFilter: setTagFilter,
    setMode: setMode,
    refresh: function () {
      if (!this.started) return;
      var pal = themePal();
      ["arrow-solid", "arrow-ref"].forEach(function (id) {
        var m = defs.querySelector("#" + id + " path");
        if (m) m.setAttribute("fill", id === "arrow-ref" ? pal.accent : pal.mute);
      });
      rebuildHaloGradients(); render();
      if (selectedNode) openInspector(selectedNode);
      if (snakeCfg.enabled) drawSnake();
    }
  };

  var pane = document.querySelector(".view-pane.is-active");
  if (pane && pane.dataset.pane === "graph") window.pilogGraph.start();
})();
