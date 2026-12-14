/**
 * Ground Control — Plan tab (v1)
 * Top-down floor / roof-footprint plans with live dimensions, plus a
 * pitch finder (device orientation + manual fallback).
 *
 * Pure math helpers are exported at the top and have NO DOM dependency so
 * tests/plan.test.mjs can import this file in Node. All DOM / storage /
 * sensor code lives below and only runs when mountPlan() is called.
 */

// ---------------------------------------------------------------------------
// Pure helpers (Node-safe)
// ---------------------------------------------------------------------------

export const SNAP_FT = 0.5;
export const PLAN_STORAGE_KEY = "gc-plan-v1";

export function snapFt(v, step = SNAP_FT) {
  if (!Number.isFinite(v)) return 0;
  return Math.round(v / step) * step;
}

/** 12.5 -> `12' 6"` ; 12 -> `12' 0"` ; 0.5 -> `0' 6"` */
export function formatFtIn(v) {
  const n = Number(v) || 0;
  const sign = n < 0 ? "-" : "";
  const totalIn = Math.round(Math.abs(n) * 12);
  const ft = Math.floor(totalIn / 12);
  const inch = totalIn % 12;
  return `${sign}${ft}' ${inch}"`;
}

export function formatFt(v) {
  const n = Number(v) || 0;
  return `${Math.round(n * 100) / 100} ft`;
}

/**
 * Parse a user-typed length: "12", "12.5", "12.5 ft", `12' 6"`, "12'6",
 * "12-6" (ft-in shorthand). Returns feet (number) or NaN.
 */
export function parseLengthInput(raw) {
  if (typeof raw === "number") return raw;
  const s = String(raw ?? "").trim().toLowerCase().replace(/ft\b/g, "").trim();
  if (!s) return NaN;
  const ftIn = s.match(/^(-?\d+(?:\.\d+)?)\s*'\s*(\d+(?:\.\d+)?)?\s*"?$/);
  if (ftIn) return Number(ftIn[1]) + (ftIn[2] ? Number(ftIn[2]) / 12 : 0);
  const dash = s.match(/^(-?\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/);
  if (dash) return Number(dash[1]) + Number(dash[2]) / 12;
  const plain = Number(s.replace(/["']/g, ""));
  return Number.isFinite(plain) ? plain : NaN;
}

// --- Shapes -----------------------------------------------------------------
// Rect:    { id, type:"rect",    name, x, y, w, h }          (feet, top-down)
// Polygon: { id, type:"polygon", name, points:[{x,y}, ...] } (feet)

export function rectPoints(s) {
  return [
    { x: s.x, y: s.y },
    { x: s.x + s.w, y: s.y },
    { x: s.x + s.w, y: s.y + s.h },
    { x: s.x, y: s.y + s.h },
  ];
}

export function shapePoints(s) {
  if (!s) return [];
  if (s.type === "rect") return rectPoints(s);
  return Array.isArray(s.points) ? s.points : [];
}

/** Shoelace area (sq ft), always >= 0. */
export function polygonArea(points) {
  const pts = points || [];
  if (pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

export function polygonPerimeter(points) {
  const pts = points || [];
  if (pts.length < 2) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return sum;
}

export function shapeArea(s) {
  if (!s) return 0;
  if (s.type === "rect") return Math.abs(s.w * s.h);
  return polygonArea(shapePoints(s));
}

export function shapePerimeter(s) {
  if (!s) return 0;
  if (s.type === "rect") return 2 * (Math.abs(s.w) + Math.abs(s.h));
  return polygonPerimeter(shapePoints(s));
}

/** Edges of a shape: [{ index, a, b, length }] — closed loop. */
export function shapeEdges(s) {
  const pts = shapePoints(s);
  return pts.map((a, i) => {
    const b = pts[(i + 1) % pts.length];
    return { index: i, a, b, length: Math.hypot(b.x - a.x, b.y - a.y) };
  });
}

export function totalArea(shapes) {
  return (shapes || []).reduce((n, s) => n + shapeArea(s), 0);
}

export function totalPerimeter(shapes) {
  return (shapes || []).reduce((n, s) => n + shapePerimeter(s), 0);
}

/**
 * Return a NEW shape with edge `edgeIndex` set to exactly `newLen` feet.
 * Rect: edges 0/2 (top/bottom) set width, 1/3 (right/left) set height,
 * anchored at the top-left corner.
 * Polygon: the edge's second endpoint slides along the edge direction so
 * the edge becomes newLen long; every other point is untouched (so the
 * following edge changes length — that is inherent to polygon editing).
 */
export function rescaleShapeEdge(shape, edgeIndex, newLen) {
  const len = Math.max(0, Number(newLen) || 0);
  if (!shape) return shape;
  if (shape.type === "rect") {
    const out = { ...shape };
    if (edgeIndex === 0 || edgeIndex === 2) out.w = len;
    else out.h = len;
    return out;
  }
  const pts = shapePoints(shape).map((p) => ({ ...p }));
  if (pts.length < 2) return { ...shape, points: pts };
  const i = ((edgeIndex % pts.length) + pts.length) % pts.length;
  const a = pts[i];
  const b = pts[(i + 1) % pts.length];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const cur = Math.hypot(dx, dy);
  if (cur < 1e-9) return { ...shape, points: pts };
  const ux = dx / cur;
  const uy = dy / cur;
  pts[(i + 1) % pts.length] = { x: a.x + ux * len, y: a.y + uy * len };
  return { ...shape, points: pts };
}

// --- Pitch math ---------------------------------------------------------------

/** Roof pitch X in "X/12" for a slope angle in degrees. */
export function degToPitchX(deg) {
  const d = Math.max(0, Number(deg) || 0);
  return Math.tan((d * Math.PI) / 180) * 12;
}

export function pitchXToDeg(x) {
  return (Math.atan((Number(x) || 0) / 12) * 180) / Math.PI;
}

/** Slope factor: true (sloped) area = plan area x slopeFactor. */
export function slopeFactor(deg) {
  const d = Math.max(0, Number(deg) || 0);
  return 1 / Math.cos((d * Math.PI) / 180);
}

/** Round a pitch X to the nearest 0.5 (6.24 -> 6, 6.3 -> 6.5). */
export function roundPitchHalf(x) {
  return Math.round((Number(x) || 0) * 2) / 2;
}

/**
 * Classification per Ground Control rules:
 *  - Low <= 4/12, Standard 5-9/12, Steep >= 10/12 (4.5 lands in Standard
 *    as the in-between band; the explicit flags below are what billing uses)
 *  - lowSlope flag: <= 4/12 (low-slope rules)
 *  - steepCharge flag: >= 7/12 (steep charge)
 */
export function classifyPitch(x12) {
  const x = Number(x12) || 0;
  const label = x <= 4 ? "Low" : x >= 10 ? "Steep" : "Standard";
  return { label, lowSlope: x <= 4, steepCharge: x >= 7 };
}

export function pitchReadout(deg) {
  const d = Math.max(0, Number(deg) || 0);
  const rawX = degToPitchX(d);
  const x12 = roundPitchHalf(rawX);
  const factor = slopeFactor(d);
  const cls = classifyPitch(x12);
  return { deg: d, rawX, x12, slopeFactor: factor, ...cls };
}

/** Pitched (true sloped) roof area + roofing squares from a plan area. */
export function pitchedEstimate(planAreaSqFt, deg) {
  const area = (Number(planAreaSqFt) || 0) * slopeFactor(deg);
  return { pitchedArea: area, squares: area / 100 };
}

/**
 * Tilt of the phone's back/edge plane from horizontal, from a
 * DeviceOrientation beta/gamma pair. acos(cos(beta)*cos(gamma)) is the
 * angle between the device plane and the horizontal plane regardless of
 * which way the phone is rotated on the slope or the screen orientation —
 * flat on a table reads ~0, on a 26.6-degree slope it reads ~26.6 from
 * any heading. This is the defensible single number for roof pitch.
 */
export function tiltFromOrientation(beta, gamma) {
  if (beta == null || gamma == null) return null;
  const b = (Number(beta) * Math.PI) / 180;
  const g = (Number(gamma) * Math.PI) / 180;
  const cos = Math.min(1, Math.max(-1, Math.cos(b) * Math.cos(g)));
  return (Math.acos(cos) * 180) / Math.PI;
}

// --- Summary / export ---------------------------------------------------------

export function buildPlanSummary(plan) {
  if (!plan) return "";
  const shapes = plan.shapes || [];
  const lines = [];
  lines.push(`PLAN: ${plan.name || "Untitled plan"}`);
  if (plan.address) lines.push(`Address / job: ${plan.address}`);
  lines.push("");
  if (!shapes.length) lines.push("Shapes: none yet");
  for (const s of shapes) {
    const dims = shapeEdges(s).map((e) => formatFtIn(e.length)).join(" x ");
    lines.push(
      `- ${s.name || s.type}: ${dims} | area ${shapeArea(s).toFixed(1)} sq ft | perimeter ${shapePerimeter(s).toFixed(1)} ft`,
    );
  }
  const area = totalArea(shapes);
  lines.push("");
  lines.push(`Total plan area: ${area.toFixed(1)} sq ft`);
  lines.push(`Total perimeter: ${totalPerimeter(shapes).toFixed(1)} ft`);
  const pitches = plan.pitches || [];
  if (pitches.length) {
    lines.push("");
    lines.push("Pitches:");
    for (const p of pitches) {
      const r = pitchReadout(p.deg);
      lines.push(
        `- ${p.label || "Facet"}: ${r.deg.toFixed(1)} deg = ${r.x12}/12 (${r.label}${r.lowSlope ? ", low-slope" : ""}${r.steepCharge ? ", steep charge 7/12+" : ""}), slope factor ${r.slopeFactor.toFixed(3)}`,
      );
    }
    const latest = pitches[pitches.length - 1];
    const est = pitchedEstimate(area, latest.deg);
    lines.push("");
    lines.push(
      `Pitched roof area (at ${latest.label || "latest pitch"}): ${est.pitchedArea.toFixed(1)} sq ft = ${est.squares.toFixed(2)} squares`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Storage (browser only)
// ---------------------------------------------------------------------------

function uidLocal() {
  return `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

function emptyPlan(name = "Untitled plan") {
  return { id: uidLocal(), name, address: "", shapes: [], pitches: [], updatedAt: Date.now() };
}

function loadStore() {
  try {
    const raw = localStorage.getItem(PLAN_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.plans) && parsed.plans.length) return parsed;
    }
  } catch { /* fall through to fresh store */ }
  const plan = emptyPlan();
  return { plans: [plan], currentId: plan.id };
}

function saveStore(store) {
  try { localStorage.setItem(PLAN_STORAGE_KEY, JSON.stringify(store)); } catch { /* quota */ }
}

// ---------------------------------------------------------------------------
// UI (browser only)
// ---------------------------------------------------------------------------

let mounted = null; // active mount state, so unmount can detach listeners

function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function unmountPlan() {
  if (!mounted) return;
  if (mounted.sensorOn) stopSensor(mounted);
  mounted = null;
}

function stopSensor(st) {
  if (st._onOrient) window.removeEventListener("deviceorientation", st._onOrient);
  st.sensorOn = false;
  st._onOrient = null;
}

export function mountPlan(viewEl) {
  unmountPlan();
  const store = loadStore();
  const st = {
    el: viewEl,
    store,
    mode: "floor", // "floor" | "pitch"
    tool: "select", // "select" | "rect" | "polygon"
    selectedId: null,
    polyDraft: [], // in-progress polygon points
    view: { cx: 25, cy: 20, widthFt: 55 }, // visible world width in feet
    drag: null,
    angleDeg: 0,
    sensorOn: false,
    sensorSeen: false,
    _onOrient: null,
  };
  mounted = st;

  const plan = () => st.store.plans.find((p) => p.id === st.store.currentId) || st.store.plans[0];
  const persist = () => { const p = plan(); if (p) p.updatedAt = Date.now(); saveStore(st.store); };
  const selected = () => (plan()?.shapes || []).find((s) => s.id === st.selectedId) || null;

  // -- coordinate helpers ----------------------------------------------------
  function svgEl() { return st.el.querySelector("#plan-svg"); }
  function toWorld(evt) {
    const svg = svgEl();
    if (!svg) return { x: 0, y: 0 };
    const pt = svg.createSVGPoint();
    pt.x = evt.clientX; pt.y = evt.clientY;
    const m = svg.getScreenCTM();
    if (!m) return { x: 0, y: 0 };
    const w = pt.matrixTransform(m.inverse());
    return { x: w.x, y: w.y };
  }
  function viewBox() {
    const { cx, cy, widthFt } = st.view;
    const svg = svgEl();
    const aspect = svg && svg.clientHeight > 0 ? svg.clientWidth / svg.clientHeight : 4 / 3;
    const h = widthFt / Math.max(0.4, aspect || 1.33);
    return { x: cx - widthFt / 2, y: cy - h / 2, w: widthFt, h };
  }

  // -- rendering ---------------------------------------------------------------
  function gridSvg(vb) {
    const x0 = Math.floor(vb.x), x1 = Math.ceil(vb.x + vb.w);
    const y0 = Math.floor(vb.y), y1 = Math.ceil(vb.y + vb.h);
    let out = "";
    for (let x = x0; x <= x1; x++) out += `<line class="plan-grid${x % 5 === 0 ? " major" : ""}" x1="${x}" y1="${vb.y}" x2="${x}" y2="${vb.y + vb.h}"/>`;
    for (let y = y0; y <= y1; y++) out += `<line class="plan-grid${y % 5 === 0 ? " major" : ""}" x1="${vb.x}" y1="${y}" x2="${vb.x + vb.w}" y2="${y}"/>`;
    return out;
  }

  function shapeSvg(s) {
    const pts = shapePoints(s);
    if (pts.length < 2) return "";
    const isSel = s.id === st.selectedId;
    const ptsAttr = pts.map((p) => `${p.x},${p.y}`).join(" ");
    let out = `<polygon class="plan-shape${isSel ? " sel" : ""}" data-shape="${s.id}" points="${ptsAttr}"/>`;
    // dimension labels per edge (offset slightly outward from centroid)
    const cx = pts.reduce((n, p) => n + p.x, 0) / pts.length;
    const cy = pts.reduce((n, p) => n + p.y, 0) / pts.length;
    for (const e of shapeEdges(s)) {
      if (e.length < 0.01) continue;
      const mx = (e.a.x + e.b.x) / 2, my = (e.a.y + e.b.y) / 2;
      let ox = mx - cx, oy = my - cy;
      const ol = Math.hypot(ox, oy) || 1; ox = (ox / ol) * 1.1; oy = (oy / ol) * 1.1;
      out += `<text class="plan-dim" data-dim="${s.id}:${e.index}" x="${mx + ox}" y="${my + oy}">${escHtml(formatFtIn(e.length))}</text>`;
    }
    // name label at centroid
    out += `<text class="plan-name" x="${cx}" y="${cy}">${escHtml(s.name || "")}</text>`;
    // resize handles for selected rect
    if (isSel && s.type === "rect") {
      for (let i = 0; i < 4; i++) {
        const c = pts[i];
        out += `<circle class="plan-handle" data-handle="${i}" cx="${c.x}" cy="${c.y}" r="${st.view.widthFt * 0.018}"/>`;
      }
    }
    return out;
  }

  function draftSvg() {
    let out = "";
    if (st.drag?.kind === "rect" && st.drag.cur) {
      const { start, cur } = st.drag;
      const x = Math.min(start.x, cur.x), y = Math.min(start.y, cur.y);
      out += `<rect class="plan-draft" x="${x}" y="${y}" width="${Math.abs(cur.x - start.x)}" height="${Math.abs(cur.y - start.y)}"/>`;
    }
    if (st.tool === "polygon" && st.polyDraft.length) {
      const ptsAttr = st.polyDraft.map((p) => `${p.x},${p.y}`).join(" ");
      out += `<polyline class="plan-draft" points="${ptsAttr}" fill="none"/>`;
      for (const p of st.polyDraft) out += `<circle class="plan-pt" cx="${p.x}" cy="${p.y}" r="${st.view.widthFt * 0.012}"/>`;
    }
    return out;
  }

  function totalsHtml() {
    const p = plan(); if (!p) return "";
    const area = totalArea(p.shapes);
    const sel = selected();
    const per = sel ? shapePerimeter(sel) : totalPerimeter(p.shapes);
    return `<div class="plan-totals">
      <span><strong>${area.toFixed(1)}</strong> sq ft total</span>
      <span><strong>${per.toFixed(1)} ft</strong> ${sel ? `perim · ${escHtml(sel.name || "shape")}` : "perimeter"}</span>
      <span><strong>${p.shapes.length}</strong> shape${p.shapes.length === 1 ? "" : "s"}</span>
    </div>`;
  }

  function pitchHtml() {
    const p = plan(); if (!p) return "";
    const r = pitchReadout(st.angleDeg);
    const area = totalArea(p.shapes);
    const latest = p.pitches[p.pitches.length - 1];
    const est = latest ? pitchedEstimate(area, latest.deg) : null;
    return `
    <div class="plan-pitch">
      <div class="plan-big">
        <div class="plan-big-x">${r.x12}<span>/12</span></div>
        <div class="plan-big-sub">${r.deg.toFixed(1)}° · slope factor ${r.slopeFactor.toFixed(3)}</div>
        <div class="plan-class">${r.label}${r.lowSlope ? " · low-slope ≤4/12" : ""}${r.steepCharge ? " · steep charge 7/12+" : ""}</div>
      </div>
      <div class="actions">
        ${st.sensorOn
          ? `<button type="button" id="pitch-sensor" class="primary">Sensor live — tap to stop</button>`
          : `<button type="button" id="pitch-sensor" class="primary">Start sensor</button>`}
        <button type="button" id="pitch-save">Freeze / Save reading</button>
      </div>
      <p class="muted">Lay the phone flat on the slope (back or edge). If the sensor never moves, use the slider — sensor axis can only be proven on a real phone.</p>
      <label class="plan-slider-lab">Manual angle <span id="pitch-manual-val">${st.angleDeg.toFixed(1)}°</span>
        <input type="range" id="pitch-slider" min="0" max="60" step="0.5" value="${st.angleDeg}">
      </label>
      <input type="number" id="pitch-num" min="0" max="60" step="0.5" value="${st.angleDeg}" inputmode="decimal">
      ${area > 0 && est ? `<div class="plan-payoff">Pitched roof area: <strong>${est.pitchedArea.toFixed(1)} sq ft</strong> = <strong>${est.squares.toFixed(2)} squares</strong><br><span class="muted">Plan ${area.toFixed(1)} sq ft × factor ${slopeFactor(latest.deg).toFixed(3)} (${escHtml(latest.label || "latest pitch")})</span></div>` : area > 0 ? `<div class="plan-payoff muted">Save a pitch reading to get pitched area + squares for this ${area.toFixed(1)} sq ft plan.</div>` : ""}
      <h3>Saved pitches</h3>
      ${p.pitches.length ? p.pitches.map((fp, i) => { const fr = pitchReadout(fp.deg); return `<div class="row"><span>${escHtml(fp.label || "Facet")} — ${fr.x12}/12 · ${fr.deg.toFixed(1)}° · ×${fr.slopeFactor.toFixed(3)}</span><button type="button" class="tiny" data-delpitch="${i}">Delete</button></div>`; }).join("") : `<p class="muted">None yet.</p>`}
    </div>`;
  }

  function render() {
    const p = plan();
    if (!p) { st.el.innerHTML = `<p class="muted">No plan.</p>`; return; }
    if (st.mode === "pitch") {
      st.el.innerHTML = `
        <div class="plan-wrap">
          <div class="plan-modebar">
            <button type="button" data-mode="floor">Floor Plan</button>
            <button type="button" data-mode="pitch" class="on">Pitch Finder</button>
          </div>
          ${pitchHtml()}
          <div class="actions"><button type="button" id="plan-copy">Copy summary</button></div>
        </div>`;
      bindPitch();
      bindCommon();
      return;
    }
    const vb = viewBox();
    const sel = selected();
    st.el.innerHTML = `
    <div class="plan-wrap">
      <div class="plan-modebar">
        <button type="button" data-mode="floor" class="on">Floor Plan</button>
        <button type="button" data-mode="pitch">Pitch Finder</button>
      </div>
      <label class="field"><span>Plan name</span><input id="plan-name" type="text" value="${escHtml(p.name)}"></label>
      <label class="field"><span>Address / job</span><input id="plan-address" type="text" value="${escHtml(p.address || "")}" placeholder="123 Main St, OKC"></label>
      <div class="plan-tools">
        <button type="button" data-tool="select" class="${st.tool === "select" ? "on" : ""}">Select</button>
        <button type="button" data-tool="rect" class="${st.tool === "rect" ? "on" : ""}">Rectangle</button>
        <button type="button" data-tool="polygon" class="${st.tool === "polygon" ? "on" : ""}">Polygon</button>
        ${st.tool === "polygon" && st.polyDraft.length >= 3 ? `<button type="button" id="plan-close-poly" class="primary">Close shape</button>` : ""}
        ${st.tool === "polygon" && st.polyDraft.length ? `<button type="button" id="plan-cancel-poly">Cancel</button>` : ""}
      </div>
      <div class="plan-zoom">
        <button type="button" id="plan-zoom-out" aria-label="Zoom out">−</button>
        <button type="button" id="plan-zoom-in" aria-label="Zoom in">+</button>
        <button type="button" id="plan-fit">Fit</button>
      </div>
      <svg id="plan-svg" viewBox="${vb.x} ${vb.y} ${vb.w} ${vb.h}" preserveAspectRatio="xMidYMid meet" role="application" aria-label="Floor plan canvas">
        ${gridSvg(vb)}
        ${p.shapes.map(shapeSvg).join("")}
        ${draftSvg()}
      </svg>
      ${totalsHtml()}
      ${sel ? `<div class="plan-sel">
          <label class="field"><span>Shape name</span><input id="plan-shape-name" type="text" value="${escHtml(sel.name || "")}"></label>
          <p class="muted">${sel.type} · ${shapeArea(sel).toFixed(1)} sq ft · ${shapePerimeter(sel).toFixed(1)} ft perimeter. Tap any dimension label to type an exact length.</p>
          <div class="actions"><button type="button" id="plan-del-shape">Delete shape</button></div>
        </div>` : `<p class="muted">Rectangle: drag to draw. Polygon: tap points, then Close. Select: drag to move, drag corners to resize, tap a dimension to set its exact length. Grid snaps to 0.5 ft.</p>`}
      <div class="actions">
        <button type="button" id="plan-save" class="primary">Save plan</button>
        <button type="button" id="plan-new">New plan</button>
        <button type="button" id="plan-copy">Copy summary</button>
      </div>
      <h3>Saved plans</h3>
      ${st.store.plans.map((pl) => `<div class="row"><span>${escHtml(pl.name)}${pl.id === p.id ? " · current" : ""} <span class="muted">${(pl.shapes || []).length} shapes</span></span><span><button type="button" class="tiny" data-loadplan="${pl.id}">Load</button> <button type="button" class="tiny" data-delplan="${pl.id}">Delete</button></span></div>`).join("")}
    </div>`;
    bindFloor();
    bindCommon();
  }

  function bindCommon() {
    st.el.querySelectorAll("[data-mode]").forEach((b) => {
      b.onclick = () => { st.mode = b.dataset.mode; st.polyDraft = []; render(); };
    });
    const copyBtn = st.el.querySelector("#plan-copy");
    if (copyBtn) copyBtn.onclick = async () => {
      const text = buildPlanSummary(plan());
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; }
      catch {
        const ta = document.createElement("textarea");
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { ok = document.execCommand("copy"); } catch { ok = false; }
        ta.remove();
      }
      copyBtn.textContent = ok ? "Copied ✓" : "Copy failed — long-press to copy";
      setTimeout(() => render(), 900);
    };
  }

  function bindFloor() {
    const p = plan();
    const nameEl = st.el.querySelector("#plan-name");
    if (nameEl) nameEl.onchange = () => { p.name = nameEl.value.trim() || "Untitled plan"; persist(); render(); };
    const addrEl = st.el.querySelector("#plan-address");
    if (addrEl) addrEl.onchange = () => { p.address = addrEl.value; persist(); };
    st.el.querySelectorAll("[data-tool]").forEach((b) => {
      b.onclick = () => { st.tool = b.dataset.tool; if (st.tool !== "polygon") st.polyDraft = []; render(); };
    });
    const closeBtn = st.el.querySelector("#plan-close-poly");
    if (closeBtn) closeBtn.onclick = () => finishPolygon();
    const cancelBtn = st.el.querySelector("#plan-cancel-poly");
    if (cancelBtn) cancelBtn.onclick = () => { st.polyDraft = []; render(); };
    st.el.querySelector("#plan-zoom-in").onclick = () => { st.view.widthFt = Math.max(10, st.view.widthFt * 0.8); render(); };
    st.el.querySelector("#plan-zoom-out").onclick = () => { st.view.widthFt = Math.min(200, st.view.widthFt * 1.25); render(); };
    st.el.querySelector("#plan-fit").onclick = () => {
      const pts = p.shapes.flatMap(shapePoints);
      if (!pts.length) { st.view = { cx: 25, cy: 20, widthFt: 55 }; render(); return; }
      const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
      const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
      st.view = { cx: (Math.max(...xs) + Math.min(...xs)) / 2, cy: (Math.max(...ys) + Math.min(...ys)) / 2, widthFt: Math.min(200, Math.max(15, w * 1.25, h * 1.6)) };
      render();
    };
    const saveBtn = st.el.querySelector("#plan-save");
    if (saveBtn) saveBtn.onclick = () => { persist(); saveBtn.textContent = "Saved ✓"; setTimeout(() => render(), 700); };
    st.el.querySelector("#plan-new").onclick = () => {
      const np = emptyPlan(`Plan ${st.store.plans.length + 1}`);
      st.store.plans.unshift(np); st.store.currentId = np.id; st.selectedId = null; st.polyDraft = [];
      persist(); render();
    };
    st.el.querySelectorAll("[data-loadplan]").forEach((b) => {
      b.onclick = () => { st.store.currentId = b.dataset.loadplan; st.selectedId = null; st.polyDraft = []; persist(); render(); };
    });
    st.el.querySelectorAll("[data-delplan]").forEach((b) => {
      b.onclick = () => {
        st.store.plans = st.store.plans.filter((pl) => pl.id !== b.dataset.delplan);
        if (!st.store.plans.length) st.store.plans = [emptyPlan()];
        if (!st.store.plans.find((pl) => pl.id === st.store.currentId)) st.store.currentId = st.store.plans[0].id;
        st.selectedId = null; persist(); render();
      };
    });
    const shapeName = st.el.querySelector("#plan-shape-name");
    if (shapeName) shapeName.onchange = () => { const s = selected(); if (s) { s.name = shapeName.value; persist(); render(); } };
    const delShape = st.el.querySelector("#plan-del-shape");
    if (delShape) delShape.onclick = () => {
      p.shapes = p.shapes.filter((s) => s.id !== st.selectedId);
      st.selectedId = null; persist(); render();
    };

    const svg = svgEl();
    if (!svg) return;
    svg.style.touchAction = "none";

    svg.addEventListener("pointerdown", (evt) => {
      const w = toWorld(evt);
      const dimEl = evt.target.closest?.("[data-dim]");
      if (dimEl && st.tool === "select") {
        const [sid, ei] = dimEl.dataset.dim.split(":");
        const shape = p.shapes.find((s) => s.id === sid);
        if (!shape) return;
        const edge = shapeEdges(shape)[Number(ei)];
        const raw = window.prompt(`Exact length for this edge (ft, or 12' 6")`, edge ? String(Math.round(edge.length * 100) / 100) : "");
        if (raw == null) return;
        const len = parseLengthInput(raw);
        if (!Number.isFinite(len) || len <= 0) return;
        const idx = p.shapes.indexOf(shape);
        p.shapes[idx] = rescaleShapeEdge(shape, Number(ei), len);
        st.selectedId = sid; persist(); render();
        return;
      }
      const handleEl = evt.target.closest?.("[data-handle]");
      if (handleEl && st.tool === "select") {
        const s = selected();
        if (s?.type === "rect") {
          st.drag = { kind: "resize", handle: Number(handleEl.dataset.handle), startRect: { ...s } };
          svg.setPointerCapture(evt.pointerId);
        }
        return;
      }
      if (st.tool === "rect") {
        const start = { x: snapFt(w.x), y: snapFt(w.y) };
        st.drag = { kind: "rect", start, cur: start };
        svg.setPointerCapture(evt.pointerId);
        return;
      }
      if (st.tool === "polygon") {
        const pt = { x: snapFt(w.x), y: snapFt(w.y) };
        if (st.polyDraft.length >= 3) {
          const first = st.polyDraft[0];
          if (Math.hypot(pt.x - first.x, pt.y - first.y) < 1) { finishPolygon(); return; }
        }
        st.polyDraft.push(pt);
        render();
        return;
      }
      // select tool
      const shapeEl = evt.target.closest?.("[data-shape]");
      if (shapeEl) {
        const s = p.shapes.find((x) => x.id === shapeEl.dataset.shape);
        if (s) {
          st.selectedId = s.id;
          st.drag = { kind: "move", shapeId: s.id, start: w, orig: JSON.parse(JSON.stringify(s)) };
          svg.setPointerCapture(evt.pointerId);
          render();
        }
      } else {
        st.selectedId = null;
        st.drag = { kind: "pan", start: w, origView: { ...st.view } };
        svg.setPointerCapture(evt.pointerId);
      }
    });

    svg.addEventListener("pointermove", (evt) => {
      if (!st.drag) return;
      const w = toWorld(evt);
      const d = st.drag;
      if (d.kind === "rect") { d.cur = { x: snapFt(w.x), y: snapFt(w.y) }; refreshSvgOnly(); return; }
      if (d.kind === "pan") {
        st.view.cx = d.origView.cx - (w.x - d.start.x);
        st.view.cy = d.origView.cy - (w.y - d.start.y);
        refreshSvgOnly(); return;
      }
      if (d.kind === "move") {
        const s = p.shapes.find((x) => x.id === d.shapeId);
        if (!s) return;
        const dx = snapFt(w.x - d.start.x), dy = snapFt(w.y - d.start.y);
        if (s.type === "rect") { s.x = d.orig.x + dx; s.y = d.orig.y + dy; }
        else s.points = d.orig.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
        refreshSvgOnly(); return;
      }
      if (d.kind === "resize") {
        const s = selected(); if (!s) return;
        const r0 = d.startRect;
        const sx = snapFt(w.x), sy = snapFt(w.y);
        let { x, y, w: rw, h: rh } = r0;
        if (d.handle === 0) { rw = r0.x + r0.w - sx; rh = r0.y + r0.h - sy; x = sx; y = sy; }
        if (d.handle === 1) { rw = sx - r0.x; rh = r0.y + r0.h - sy; y = sy; }
        if (d.handle === 2) { rw = sx - r0.x; rh = sy - r0.y; }
        if (d.handle === 3) { rw = r0.x + r0.w - sx; rh = sy - r0.y; x = sx; }
        if (rw >= 0.5 && rh >= 0.5) { s.x = x; s.y = y; s.w = rw; s.h = rh; }
        refreshSvgOnly();
      }
    });

    const endDrag = () => {
      if (!st.drag) return;
      const d = st.drag; st.drag = null;
      if (d.kind === "rect" && d.cur) {
        const wdt = Math.abs(d.cur.x - d.start.x), hgt = Math.abs(d.cur.y - d.start.y);
        if (wdt >= 0.5 && hgt >= 0.5) {
          const shape = { id: uidLocal(), type: "rect", name: `Room ${p.shapes.length + 1}`, x: Math.min(d.start.x, d.cur.x), y: Math.min(d.start.y, d.cur.y), w: wdt, h: hgt };
          p.shapes.push(shape); st.selectedId = shape.id; persist();
        }
      }
      if (d.kind === "move" || d.kind === "resize") persist();
      render();
    };
    svg.addEventListener("pointerup", endDrag);
    svg.addEventListener("pointercancel", endDrag);
  }

  /** Lightweight re-render of just the SVG during drags (avoids rebinding inputs). */
  function refreshSvgOnly() {
    const svg = svgEl(); if (!svg) return;
    const p = plan(); const vb = viewBox();
    svg.setAttribute("viewBox", `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
    svg.innerHTML = `${gridSvg(vb)}${p.shapes.map(shapeSvg).join("")}${draftSvg()}`;
    const totals = st.el.querySelector(".plan-totals");
    if (totals) totals.outerHTML = totalsHtml();
  }

  function finishPolygon() {
    const p = plan();
    if (st.polyDraft.length < 3) return;
    const shape = { id: uidLocal(), type: "polygon", name: `Footprint ${p.shapes.length + 1}`, points: st.polyDraft.map((pt) => ({ ...pt })) };
    p.shapes.push(shape);
    st.selectedId = shape.id;
    st.polyDraft = [];
    persist(); render();
  }

  function bindPitch() {
    const p = plan();
    const slider = st.el.querySelector("#pitch-slider");
    const num = st.el.querySelector("#pitch-num");
    const setAngle = (deg, rerender = false) => {
      st.angleDeg = Math.min(60, Math.max(0, Number(deg) || 0));
      const val = st.el.querySelector("#pitch-manual-val");
      if (val) val.textContent = `${st.angleDeg.toFixed(1)}°`;
      if (slider && document.activeElement !== slider) slider.value = st.angleDeg;
      if (num && document.activeElement !== num) num.value = st.angleDeg;
      if (rerender) render();
    };
    if (slider) slider.oninput = () => setAngle(slider.value);
    if (slider) slider.onchange = () => render();
    if (num) num.onchange = () => { setAngle(num.value); render(); };

    const sensorBtn = st.el.querySelector("#pitch-sensor");
    if (sensorBtn) sensorBtn.onclick = async () => {
      if (st.sensorOn) { stopSensor(st); render(); return; }
      // iOS 13+ requires an explicit permission request from a user gesture.
      try {
        if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
          const res = await DeviceOrientationEvent.requestPermission();
          if (res !== "granted") { sensorBtn.textContent = "Sensor permission denied"; return; }
        }
      } catch { sensorBtn.textContent = "Sensor unavailable — use slider"; return; }
      st._onOrient = (evt) => {
        const tilt = tiltFromOrientation(evt.beta, evt.gamma);
        if (tilt == null) return;
        if (Math.abs(tilt - st.angleDeg) < 0.2 && st.sensorSeen) return;
        st.sensorSeen = true;
        st.angleDeg = Math.min(60, tilt);
        // Update readout in place; full render would fight the event stream.
        const wrap = st.el.querySelector(".plan-pitch");
        if (wrap) {
          const parent = wrap.parentElement;
          const tmp = document.createElement("div");
          tmp.innerHTML = pitchHtml();
          const fresh = tmp.firstElementChild;
          // Keep sensor button state: pitchHtml re-renders from st.sensorOn (true).
          parent.replaceChild(fresh, wrap);
          bindPitch();
        }
      };
      window.addEventListener("deviceorientation", st._onOrient);
      st.sensorOn = true;
      render();
    };

    const saveBtn = st.el.querySelector("#pitch-save");
    if (saveBtn) saveBtn.onclick = () => {
      const label = window.prompt("Facet label", "Main roof") ?? "Main roof";
      const r = pitchReadout(st.angleDeg);
      p.pitches.push({ label: label || "Main roof", deg: Math.round(r.deg * 10) / 10, at: new Date().toISOString() });
      persist(); render();
    };
    st.el.querySelectorAll("[data-delpitch]").forEach((b) => {
      b.onclick = () => { p.pitches.splice(Number(b.dataset.delpitch), 1); persist(); render(); };
    });
  }

  persist();
  render();
  return { unmount: unmountPlan };
}

// Back-compat alias some callers may prefer.
export const renderPlan = mountPlan;
