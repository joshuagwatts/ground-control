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

/**
 * Faces of a shape in outline order, for the Measurements panel:
 * [{ index, label: "Face 1", a, b, length }, ...] — one entry per edge,
 * Face 1 is the first edge (top edge for a rect), going around the outline.
 */
export function shapeFaces(s) {
  return shapeEdges(s).map((e) => ({ ...e, label: `Face ${e.index + 1}` }));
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

// --- Flat 2D outline editing (v2) -------------------------------------------
// Everything here is plan-view only: shapes are flat outlines on the floor
// plan — no height, nothing stands up. Extend = push one edge of the 2D
// outline straight out, slice = split an edge with a new point, bevel =
// chamfer a corner flat. All of these return NEW shapes
// and auto-convert rects to editable polygons (rectToPolygon).

/** Rect -> equivalent 4-point polygon (id/name preserved). Polygons pass through (copied). */
export function rectToPolygon(shape) {
  if (!shape) return shape;
  if (shape.type !== "rect") {
    return { ...shape, type: "polygon", points: shapePoints(shape).map((p) => ({ ...p })) };
  }
  return { id: shape.id, type: "polygon", name: shape.name, points: rectPoints(shape) };
}

/** Ensure any shape (incl. one stored by v1) is a valid rect or polygon. */
export function normalizeShape(s) {
  if (!s || typeof s !== "object") return null;
  if (s.type === "rect") {
    const out = { id: s.id || "", type: "rect", name: s.name || "", x: Number(s.x) || 0, y: Number(s.y) || 0, w: Number(s.w) || 0, h: Number(s.h) || 0 };
    return out;
  }
  const pts = (Array.isArray(s.points) ? s.points : [])
    .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
    .map((p) => ({ x: Number(p.x), y: Number(p.y) }));
  if (pts.length < 3) return null;
  return { id: s.id || "", type: "polygon", name: s.name || "", points: pts };
}

/** Validate/normalize a whole plan (v1 saves load unchanged in meaning). */
export function normalizePlan(plan) {
  if (!plan || typeof plan !== "object") return null;
  return {
    ...plan,
    name: plan.name || "Untitled plan",
    address: plan.address || "",
    shapes: (Array.isArray(plan.shapes) ? plan.shapes : []).map(normalizeShape).filter(Boolean),
    pitches: Array.isArray(plan.pitches) ? plan.pitches : [],
  };
}

/** Signed shoelace area: sign encodes winding. */
export function signedPolygonArea(points) {
  const pts = points || [];
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]; const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

export function polygonCentroid(points) {
  const pts = points || [];
  if (!pts.length) return { x: 0, y: 0 };
  return { x: pts.reduce((n, p) => n + p.x, 0) / pts.length, y: pts.reduce((n, p) => n + p.y, 0) / pts.length };
}

/**
 * Outward unit normal of edge `edgeIndex`. Derived from the signed area
 * (winding): for positive winding the outward side is the right of the edge
 * direction, for negative winding it is the left. This is a LOCAL test, so
 * it points away from the interior even on concave edges, where a
 * centroid-based test can lie.
 */
export function edgeOutwardNormal(points, edgeIndex) {
  const pts = points || [];
  if (pts.length < 2) return { x: 0, y: 0 };
  const i = ((edgeIndex % pts.length) + pts.length) % pts.length;
  const a = pts[i]; const b = pts[(i + 1) % pts.length];
  const dx = b.x - a.x; const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return { x: 0, y: 0 };
  const winding = signedPolygonArea(pts) >= 0 ? 1 : -1;
  // right normal of (dx,dy) is (dy,-dx); flip when winding is negative.
  return { x: (winding * dy) / len, y: (-winding * dx) / len };
}

/**
 * Extend edge `edgeIndex` straight out by `distance` ft in the flat plan,
 * along its outward normal (a negative distance pushes the edge inward,
 * cutting a notch into the outline). The original edge's
 * endpoints stay; a translated copy of the edge is inserted between them,
 * adding exactly 2 vertices. Outline order: ... a, a+extended, b+extended,
 * b ... which keeps a simple outline for an outward bump-out, and for an
 * inward notch as long as |distance| stays within the neighbouring walls.
 * Area changes by edgeLength x distance (signed).
 */
export function extrudeEdge(shape, edgeIndex, distance) {
  const poly = rectToPolygon(shape);
  if (!poly || !poly.points || poly.points.length < 3) return poly;
  const d = Number(distance) || 0;
  if (!d) return poly;
  const pts = poly.points;
  const i = ((edgeIndex % pts.length) + pts.length) % pts.length;
  const a = pts[i]; const b = pts[(i + 1) % pts.length];
  const n = edgeOutwardNormal(pts, i);
  const a2 = { x: a.x + n.x * d, y: a.y + n.y * d };
  const b2 = { x: b.x + n.x * d, y: b.y + n.y * d };
  const out = pts.map((p) => ({ ...p }));
  out.splice(i + 1, 0, a2, b2);
  return { ...poly, points: out };
}

/** Project point p onto edge a->b. Returns { point, distFromA, t, dist }. */
export function projectPointOnEdge(a, b, p) {
  const dx = b.x - a.x; const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return { point: { ...a }, distFromA: 0, t: 0, dist: Math.hypot(p.x - a.x, p.y - a.y) };
  const len = Math.sqrt(len2);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.min(1, Math.max(0, t));
  const point = { x: a.x + dx * t, y: a.y + dy * t };
  return { point, distFromA: t * len, t, dist: Math.hypot(p.x - point.x, p.y - point.y) };
}

/**
 * Slice edge `edgeIndex`: insert a new vertex `distanceFromStart` ft from
 * the edge's first endpoint, splitting it into two edges whose lengths sum
 * to the original. Distance is clamped inside the edge (0.25 ft margins).
 */
export function sliceEdge(shape, edgeIndex, distanceFromStart) {
  const poly = rectToPolygon(shape);
  if (!poly || !poly.points || poly.points.length < 2) return poly;
  const pts = poly.points;
  const i = ((edgeIndex % pts.length) + pts.length) % pts.length;
  const a = pts[i]; const b = pts[(i + 1) % pts.length];
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 1e-9) return poly;
  let d = Number(distanceFromStart);
  if (!Number.isFinite(d)) d = len / 2;
  d = Math.min(len - 0.25, Math.max(0.25, d));
  if (len <= 0.5) return poly;
  const t = d / len;
  const np = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  const out = pts.map((p) => ({ ...p }));
  out.splice(i + 1, 0, np);
  return { ...poly, points: out };
}

/** Slice at an arbitrary tapped point: project it onto the edge first. */
export function sliceEdgeAtPoint(shape, edgeIndex, point) {
  const pts = shapePoints(shape);
  if (pts.length < 2) return rectToPolygon(shape);
  const i = ((edgeIndex % pts.length) + pts.length) % pts.length;
  const proj = projectPointOnEdge(pts[i], pts[(i + 1) % pts.length], point);
  return sliceEdge(shape, edgeIndex, proj.distFromA);
}

/** Effective bevel distance after clamping to half the shorter adjacent edge. */
export function effectiveBevelDistance(points, vertexIndex, distance) {
  const pts = points || [];
  if (pts.length < 3) return 0;
  const i = ((vertexIndex % pts.length) + pts.length) % pts.length;
  const v = pts[i];
  const prev = pts[(i - 1 + pts.length) % pts.length];
  const next = pts[(i + 1) % pts.length];
  const shorter = Math.min(Math.hypot(v.x - prev.x, v.y - prev.y), Math.hypot(next.x - v.x, next.y - v.y));
  const d = Number(distance) || 0;
  return Math.max(0, Math.min(d, shorter / 2));
}

/**
 * Bevel (chamfer) corner `vertexIndex`: replace the corner point with two
 * points set back `distance` ft along each adjacent edge (clamped via
 * effectiveBevelDistance), joined by a new edge. Net +1 vertex.
 */
export function bevelCorner(shape, vertexIndex, distance) {
  const poly = rectToPolygon(shape);
  if (!poly || !poly.points || poly.points.length < 3) return poly;
  const pts = poly.points;
  const i = ((vertexIndex % pts.length) + pts.length) % pts.length;
  const d = effectiveBevelDistance(pts, i, distance);
  if (d <= 0) return poly;
  const v = pts[i];
  const prev = pts[(i - 1 + pts.length) % pts.length];
  const next = pts[(i + 1) % pts.length];
  const toPrev = Math.hypot(prev.x - v.x, prev.y - v.y) || 1;
  const toNext = Math.hypot(next.x - v.x, next.y - v.y) || 1;
  const p1 = { x: v.x + ((prev.x - v.x) / toPrev) * d, y: v.y + ((prev.y - v.y) / toPrev) * d };
  const p2 = { x: v.x + ((next.x - v.x) / toNext) * d, y: v.y + ((next.y - v.y) / toNext) * d };
  const out = pts.map((p) => ({ ...p }));
  out.splice(i, 1, p1, p2);
  return { ...poly, points: out };
}

/** Delete a vertex; refuses to go below a triangle (3 vertices). */
export function deleteVertex(shape, vertexIndex) {
  const poly = rectToPolygon(shape);
  if (!poly || !poly.points || poly.points.length <= 3) return poly;
  const pts = poly.points;
  const i = ((vertexIndex % pts.length) + pts.length) % pts.length;
  const out = pts.map((p) => ({ ...p }));
  out.splice(i, 1);
  return { ...poly, points: out };
}

// --- Drag-bevel (the gold pin) ------------------------------------------------
// Bevel by dragging a pin on the corner instead of typing a number. The pin
// travels on the corner's bisector — the direction from the corner toward
// the midpoint of the chamfer a bevel would cut. If a bevel with setback d
// cuts points at distance d along both edges, the chamfer's midpoint sits at
// distance d * cos(phi/2) from the corner along that bisector (phi = the
// angle at the corner between the two edges). So a pin dragged to distance
// t along the bisector maps to setback d = t / cos(phi/2), and a pin resting
// on an existing chamfer's midpoint reads back exactly that chamfer's d.

/** Setback below this (ft) snaps to 0 — the corner stays / becomes sharp. */
export const BEVEL_SNAP_FT = 0.25;

/**
 * Corner geometry for the bevel pin: unit vectors toward the previous and
 * next points, the bisector unit direction (toward the chamfer midpoint),
 * cos(phi/2), and the bevel clamp (half the shorter adjacent edge).
 * Returns null for a degenerate corner (zero-length edge, or a straight
 * 180-degree point where the bisector direction is undefined).
 */
export function cornerBisector(points, vertexIndex) {
  const pts = points || [];
  if (pts.length < 3) return null;
  const i = ((vertexIndex % pts.length) + pts.length) % pts.length;
  const v = pts[i];
  const prev = pts[(i - 1 + pts.length) % pts.length];
  const next = pts[(i + 1) % pts.length];
  const lp = Math.hypot(prev.x - v.x, prev.y - v.y);
  const ln = Math.hypot(next.x - v.x, next.y - v.y);
  if (lp < 1e-9 || ln < 1e-9) return null;
  const u = { x: (prev.x - v.x) / lp, y: (prev.y - v.y) / lp };
  const w = { x: (next.x - v.x) / ln, y: (next.y - v.y) / ln };
  const sx = u.x + w.x, sy = u.y + w.y;
  const sl = Math.hypot(sx, sy);
  if (sl < 1e-6) return null; // straight point — no bisector, no pin
  const cosPhi = Math.min(1, Math.max(-1, u.x * w.x + u.y * w.y));
  return {
    index: i,
    vertex: { ...v },
    dir: { x: sx / sl, y: sy / sl },
    cosHalf: sl / 2, // == cos(phi/2)
    angleDeg: (Math.acos(cosPhi) * 180) / Math.PI,
    maxD: Math.min(lp, ln) / 2,
  };
}

/** Where the pin rests on a SHARP corner: offsetFt from the corner along the bisector. */
export function bevelPinPoint(points, vertexIndex, offsetFt) {
  const info = cornerBisector(points, vertexIndex);
  if (!info) return null;
  return { x: info.vertex.x + info.dir.x * offsetFt, y: info.vertex.y + info.dir.y * offsetFt };
}

/**
 * Setback for a pin dragged to world `point`: project the point onto the
 * bisector line through the corner, subtract baseDist (the pin's rest
 * offset on a sharp corner, so resting = d 0; 0 for an existing chamfer,
 * whose pin rests on the chamfer midpoint), divide by cos(phi/2), clamp
 * to [0, maxD]. Returns { d, raw, t, maxD } — d is clamped but NOT snapped;
 * snapping lives in the apply* helpers.
 */
export function bevelSetbackFromPin(points, vertexIndex, point, baseDist = 0) {
  const info = cornerBisector(points, vertexIndex);
  if (!info || !point) return { d: 0, raw: 0, t: 0, maxD: 0 };
  const t = (point.x - info.vertex.x) * info.dir.x + (point.y - info.vertex.y) * info.dir.y;
  const raw = (t - (Number(baseDist) || 0)) / info.cosHalf;
  return { d: Math.max(0, Math.min(info.maxD, raw)), raw, t, maxD: info.maxD };
}

/**
 * Drag-bevel a sharp corner: returns { shape, d }. d below BEVEL_SNAP_FT
 * snaps to 0 and the ORIGINAL shape is returned untouched (still a rect if
 * it was one — no conversion for a no-op). Otherwise the result is exactly
 * bevelCorner(shape, vertexIndex, d).
 */
export function applyBevelDrag(shape, vertexIndex, point, baseDist = 0) {
  const poly = rectToPolygon(shape);
  if (!poly || !poly.points) return { shape, d: 0 };
  const { d } = bevelSetbackFromPin(poly.points, vertexIndex, point, baseDist);
  if (d < BEVEL_SNAP_FT) return { shape, d: 0 };
  return { shape: bevelCorner(shape, vertexIndex, d), d };
}

/** Intersection of the line through a,b with the line through c,d, or null when (near-)parallel. */
export function lineIntersection(a, b, c, d) {
  const d1x = b.x - a.x, d1y = b.y - a.y;
  const d2x = d.x - c.x, d2y = d.y - c.y;
  const denom = d1x * d2y - d1y * d2x;
  const scale = Math.hypot(d1x, d1y) * Math.hypot(d2x, d2y);
  if (scale < 1e-12 || Math.abs(denom) < 1e-9 * scale) return null;
  const t = ((c.x - a.x) * d2y - (c.y - a.y) * d2x) / denom;
  return { x: a.x + d1x * t, y: a.y + d1y * t };
}

/**
 * Detect an existing chamfer on edge `edgeIndex` and reconstruct its
 * virtual (original sharp) corner: the intersection of the lines extending
 * the two faces adjacent to the edge. An edge only counts as a chamfer
 * when the two endpoints sit at (nearly) EQUAL setbacks from that virtual
 * corner, each endpoint lies between the virtual corner and its outer
 * neighbour, and the setback respects the usual bevel clamp for the
 * restored corner. Returns { edgeIndex, virtualCorner, setback, midPoint,
 * restoredPoints } or null (incl. the near-parallel degenerate case).
 */
export function chamferInfo(points, edgeIndex) {
  const pts = points || [];
  const n = pts.length;
  if (n < 4) return null;
  const i = ((edgeIndex % n) + n) % n;
  const pA = pts[i], pB = pts[(i + 1) % n];
  const prev = pts[(i - 1 + n) % n], next = pts[(i + 2) % n];
  const vc = lineIntersection(prev, pA, next, pB);
  if (!vc) return null;
  const dA = Math.hypot(pA.x - vc.x, pA.y - vc.y);
  const dB = Math.hypot(pB.x - vc.x, pB.y - vc.y);
  if (Math.min(dA, dB) < 0.05) return null;
  if (Math.abs(dA - dB) > Math.max(0.03, 0.03 * Math.max(dA, dB))) return null;
  const between = (outer, p) => {
    const ex = vc.x - outer.x, ey = vc.y - outer.y;
    const len2 = ex * ex + ey * ey;
    if (len2 < 1e-12) return false;
    const s = ((p.x - outer.x) * ex + (p.y - outer.y) * ey) / len2;
    return s > 0.001 && s < 0.999;
  };
  if (!between(prev, pA) || !between(next, pB)) return null;
  const restoredPoints = pts.map((p) => ({ ...p }));
  restoredPoints.splice(i, 2, { ...vc });
  const setback = (dA + dB) / 2;
  if (setback > effectiveBevelDistance(restoredPoints, i, Infinity) + 1e-6) return null;
  return {
    edgeIndex: i,
    virtualCorner: vc,
    setback,
    midPoint: { x: (pA.x + pB.x) / 2, y: (pA.y + pB.y) / 2 },
    restoredPoints,
  };
}

/** The shape with an existing chamfer's two points replaced by the sharp corner, or null. */
export function restoreChamferCorner(shape, edgeIndex) {
  const ci = chamferInfo(shapePoints(shape), edgeIndex);
  if (!ci) return null;
  const poly = rectToPolygon(shape);
  return { ...poly, points: ci.restoredPoints };
}

/**
 * Drag the pin of an EXISTING chamfer (edge `edgeIndex`): reconstruct the
 * virtual corner, then run the same drag math from it — the pin rests on
 * the chamfer midpoint, so baseDist is 0 and the current setback reads
 * back exactly. Dragging far enough in restores the sharp corner (the
 * returned shape is the restored one, d = 0). Returns
 * { shape, d, vertexIndex, virtualCorner } or null when the edge is not a
 * detectable chamfer.
 */
export function applyChamferDrag(shape, edgeIndex, point) {
  const ci = chamferInfo(shapePoints(shape), edgeIndex);
  if (!ci) return null;
  const poly = rectToPolygon(shape);
  const restored = { ...poly, points: ci.restoredPoints };
  const { d } = bevelSetbackFromPin(ci.restoredPoints, ci.edgeIndex, point, 0);
  if (d < BEVEL_SNAP_FT) return { shape: restored, d: 0, vertexIndex: ci.edgeIndex, virtualCorner: ci.virtualCorner };
  return { shape: bevelCorner(restored, ci.edgeIndex, d), d, vertexIndex: ci.edgeIndex, virtualCorner: ci.virtualCorner };
}

// --- Undo / redo history (pure) ----------------------------------------------
// History snapshots the floor-plan SHAPES ONLY — pitch readings saved on a
// plan are not part of undo history. A snapshot (deep clone of the shapes
// array) is pushed BEFORE a committed edit: one push per finished operation
// or finished drag, never per pointer move, so a whole drag = one undo step.

export function cloneShapes(shapes) {
  return JSON.parse(JSON.stringify(shapes || []));
}

export function createHistory(limit = 100) {
  const n = Math.floor(Number(limit) || 100);
  return { past: [], future: [], limit: Math.max(1, n) };
}

/** Push the pre-edit shapes snapshot; a new edit clears the redo stack. */
export function pushHistory(h, shapes) {
  if (!h) return h;
  h.past.push(cloneShapes(shapes));
  while (h.past.length > h.limit) h.past.shift();
  h.future.length = 0;
  return h;
}

export function canUndo(h) { return !!h && h.past.length > 0; }
export function canRedo(h) { return !!h && h.future.length > 0; }

/**
 * Undo: returns the shapes snapshot to restore, or null when there is
 * nothing to undo. The current shapes are pushed onto the redo stack.
 */
export function undoHistory(h, currentShapes) {
  if (!canUndo(h)) return null;
  h.future.push(cloneShapes(currentShapes));
  return h.past.pop();
}

/** Redo: returns the shapes snapshot to restore, or null when empty. */
export function redoHistory(h, currentShapes) {
  if (!canRedo(h)) return null;
  h.past.push(cloneShapes(currentShapes));
  while (h.past.length > h.limit) h.past.shift();
  return h.future.pop();
}

// --- Hit testing (pure) --------------------------------------------------------

/** Ray-casting point-in-polygon (points = [{x,y}, ...]). */
export function pointInPolygon(point, points) {
  const pts = points || [];
  if (pts.length < 3 || !point) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > point.y) !== (b.y > point.y)) {
      const xInt = a.x + ((point.y - a.y) / (b.y - a.y)) * (b.x - a.x);
      if (point.x < xInt) inside = !inside;
    }
  }
  return inside;
}

/**
 * Topmost shape whose filled outline contains `point`, or null. Shapes are
 * drawn in array order, so the LAST matching shape is the one on top.
 */
export function shapeAtPoint(shapes, point) {
  const list = shapes || [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (pointInPolygon(point, shapePoints(list[i]))) return list[i];
  }
  return null;
}

// --- Multi-touch navigation (pure) --------------------------------------------
// The plan view is { cx, cy, widthFt }: the world point at the centre of the
// canvas and how many feet fit across its width. A pinch is described by the
// two pointers' midpoint (px, relative to the canvas top-left) and the
// distance between them (px).

export const MIN_VIEW_FT = 10;
export const MAX_VIEW_FT = 200;

export function pinchFromPoints(p1, p2) {
  return {
    midX: (p1.x + p2.x) / 2,
    midY: (p1.y + p2.y) / 2,
    dist: Math.hypot(p2.x - p1.x, p2.y - p1.y),
  };
}

/**
 * New view for a pinch moving from `prev` to `next` on a canvas of
 * { w, h } px. The plan point under the pointers' midpoint stays under the
 * midpoint (zoom is anchored there), moving the midpoint pans, and the
 * width is clamped to the same range as the + / - zoom buttons.
 */
export function pinchTransform(view, canvas, prev, next) {
  const w = Number(canvas?.w) || 0;
  const h = Number(canvas?.h) || 0;
  if (!view || w <= 0 || h <= 0 || !prev || !next) return view;
  const ppf = w / view.widthFt; // px per foot (same for y: view height in ft = widthFt * h / w)
  const anchorX = view.cx + (prev.midX - w / 2) / ppf;
  const anchorY = view.cy + (prev.midY - h / 2) / ppf;
  let widthFt = view.widthFt;
  if (prev.dist > 1e-6 && next.dist > 1e-6) widthFt = view.widthFt * (prev.dist / next.dist);
  widthFt = Math.min(MAX_VIEW_FT, Math.max(MIN_VIEW_FT, widthFt));
  const ppf2 = w / widthFt;
  return {
    cx: anchorX - (next.midX - w / 2) / ppf2,
    cy: anchorY - (next.midY - h / 2) / ppf2,
    widthFt,
  };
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
      if (parsed && Array.isArray(parsed.plans) && parsed.plans.length) {
        // v1 saves load through the normalizer (rects stay rects until edited).
        parsed.plans = parsed.plans.map(normalizePlan).filter(Boolean);
        if (parsed.plans.length) {
          if (!parsed.plans.find((p) => p.id === parsed.currentId)) parsed.currentId = parsed.plans[0].id;
          return parsed;
        }
      }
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
  if (mounted.noticeTimer) { clearTimeout(mounted.noticeTimer); mounted.noticeTimer = null; }
  if (mounted.sensorOn) stopSensor(mounted);
  if (mounted._onKey) document.removeEventListener("keydown", mounted._onKey);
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
    sheetOpen: false, // Plans sheet (name/address/save/list/copy) visibility
    editorOpen: false, // the full editor card shows ONLY on demand ([Measurements]/[Edit] in the slim bar)
    noticeTimer: null, // pending auto-clear for the transient notice bar
    tool: "select", // "select" | "rect" | "polygon" | "slice"
    history: createHistory(100), // shapes-only undo/redo (pitches excluded)
    selectedId: null,
    selEdge: null, // { shapeId, index } — selected edge (extend/slice/length)
    selVertex: null, // { shapeId, index } — selected corner (bevel/delete)
    editFace: null, // { shapeId, index } — face whose inline length editor is open
    pointers: new Map(), // pointerId -> {x,y} canvas-relative px (multi-touch nav)
    nav: null, // active two-finger gesture { prev: pinch }
    navLock: false, // after a pinch, ignore the leftover finger until all fingers are up
    notice: "",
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

  // -- notices -----------------------------------------------------------------
  // A notice is transient text, not a popup: with the editor closed it
  // takes over the slim dock bar (see panelHtml) until the next selection
  // change or ~3s pass, then the bar re-renders to the selection/hint.
  // With the editor open it shows as a single line at the top of the card
  // and clears the same way, leaving the editor open.
  function showNotice(msg) {
    st.notice = msg;
    if (st.noticeTimer) clearTimeout(st.noticeTimer);
    st.noticeTimer = setTimeout(() => {
      st.noticeTimer = null;
      if (mounted !== st) return;
      st.notice = "";
      refreshPanel();
    }, 3000);
  }
  function clearNotice() {
    st.notice = "";
    if (st.noticeTimer) { clearTimeout(st.noticeTimer); st.noticeTimer = null; }
  }
  // Every selection change closes the on-demand editor, drops any open
  // face-row editor, and clears a showing notice — selecting is quiet:
  // the slim bar, never the full editor card. Called from every canvas
  // selection path and every non-canvas selection change (delete, slice,
  // undo restore, plan/tool switch handled at their sites). Editor-internal
  // interactions (Measurements rows, face Apply) do NOT call this, so the
  // editor stays open while the user is working in it.
  function onSelectionChange() {
    st.editorOpen = false;
    st.editFace = null;
    clearNotice();
  }

  // -- undo / redo -------------------------------------------------------------
  // Snapshot the shapes BEFORE each committed edit (one per finished op or
  // finished drag — drags pass their drag-start snapshot in at pointer-up).
  const snapshotBefore = () => pushHistory(st.history, plan()?.shapes || []);
  const resetHistory = () => { st.history = createHistory(100); };
  function afterHistoryRestore() {
    const p = plan(); if (!p) return;
    // Keep the shape selection if that shape still exists; edge/corner
    // selection never survives a restore (indices may mean something else).
    if (st.selectedId && !p.shapes.find((s) => s.id === st.selectedId)) st.selectedId = null;
    st.selEdge = null; st.selVertex = null; st.polyDraft = [];
    st.editorOpen = false; st.editFace = null; // undo/redo closes the editor
    persist(); render();
  }
  function doUndo() {
    const p = plan(); if (!p) return;
    const prev = undoHistory(st.history, p.shapes);
    if (prev === null) return;
    p.shapes = prev;
    afterHistoryRestore();
  }
  function doRedo() {
    const p = plan(); if (!p) return;
    const next = redoHistory(st.history, p.shapes);
    if (next === null) return;
    p.shapes = next;
    afterHistoryRestore();
  }
  function deleteSelectedShape() {
    const p = plan(); if (!p) return;
    // Face/corner selection also counts: delete that shape. selectedId is
    // normally set alongside selEdge/selVertex, but resolve it either way.
    const targetId = st.selectedId || st.selEdge?.shapeId || st.selVertex?.shapeId;
    if (!targetId) return;
    snapshotBefore(); // delete is undoable — no confirm dialog needed
    p.shapes = p.shapes.filter((s) => s.id !== targetId);
    st.selectedId = null; st.selEdge = null; st.selVertex = null;
    onSelectionChange();
    showNotice("Shape deleted — Undo brings it back.");
    persist(); render();
  }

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
    // The view is stored as the plan point at the canvas CENTRE (cx, cy)
    // plus a width in feet; only the visible height is derived from the
    // container's aspect. So a genuine container resize (rotate, keyboard
    // opening) keeps the centre plan point exactly where it was — the
    // drawing never re-centres or rescales sideways on a resize, and
    // render() itself never touches st.view (only zoom / fit / pan /
    // pinch / wheel do, all deliberate navigation).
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

  /** Shapes in draw order, with the selected shape last (raised on top). */
  function orderedShapes(p) {
    const list = [...(p?.shapes || [])];
    list.sort((a, b) => (a.id === st.selectedId ? 1 : 0) - (b.id === st.selectedId ? 1 : 0));
    return list;
  }

  function shapeSvg(s) {
    const pts = shapePoints(s);
    if (pts.length < 2) return "";
    const isSel = s.id === st.selectedId;
    const ptsAttr = pts.map((p) => `${p.x},${p.y}`).join(" ");
    let out = "";
    // Selected shape gets a thick bright halo under its fill so the
    // selection is unmistakable at a glance (the shape is also drawn last,
    // on top of any overlapping shapes — see orderedShapes()).
    if (isSel) out += `<polygon class="plan-shape-halo" points="${ptsAttr}"/>`;
    out += `<polygon class="plan-shape${isSel ? " sel" : ""}" data-shape="${s.id}" points="${ptsAttr}"/>`;
    // dimension labels per edge (offset slightly outward from centroid)
    const cx = pts.reduce((n, p) => n + p.x, 0) / pts.length;
    const cy = pts.reduce((n, p) => n + p.y, 0) / pts.length;
    for (const e of shapeEdges(s)) {
      if (e.length < 0.01) continue;
      const mx = (e.a.x + e.b.x) / 2, my = (e.a.y + e.b.y) / 2;
      let ox = mx - cx, oy = my - cy;
      const ol = Math.hypot(ox, oy) || 1; ox = (ox / ol) * 1.1; oy = (oy / ol) * 1.1;
      const lx = mx + ox, ly = my + oy;
      const isFaceSel = isSel && st.selEdge && st.selEdge.shapeId === s.id && st.selEdge.index === e.index;
      out += `<text class="plan-dim${isFaceSel ? " sel" : ""}" data-dim="${s.id}:${e.index}" x="${lx}" y="${ly}">${escHtml(formatFtIn(e.length))}</text>`;
      // Invisible finger-sized hit box over the label: the text glyphs alone
      // are only a few px tall on a phone, so tapping the label needs this.
      const hitW = Math.max(4, st.view.widthFt * 0.13);
      const hitH = Math.max(2.6, st.view.widthFt * 0.065);
      out += `<rect class="plan-dim-hit" data-dim="${s.id}:${e.index}" x="${lx - hitW / 2}" y="${ly - hitH / 2}" width="${hitW}" height="${hitH}"/>`;
    }
    // name label at centroid
    out += `<text class="plan-name" x="${cx}" y="${cy}">${escHtml(s.name || "")}</text>`;
    // Edge hit targets (fat invisible lines) + selected-edge highlight.
    // Drawn above the fill so border taps select the edge, not the shape.
    const hitW = Math.max(0.5, st.view.widthFt * 0.014);
    for (const e of shapeEdges(s)) {
      const isEdgeSel = isSel && st.selEdge && st.selEdge.shapeId === s.id && st.selEdge.index === e.index;
      if (isEdgeSel) out += `<line class="plan-edge-sel" x1="${e.a.x}" y1="${e.a.y}" x2="${e.b.x}" y2="${e.b.y}"/>`;
      out += `<line class="plan-edge-hit" data-edge="${s.id}:${e.index}" x1="${e.a.x}" y1="${e.a.y}" x2="${e.b.x}" y2="${e.b.y}" stroke-width="${hitW}"/>`;
    }
    // resize handles for selected rect
    if (isSel && s.type === "rect") {
      for (let i = 0; i < 4; i++) {
        const c = pts[i];
        out += `<circle class="plan-handle" data-handle="${i}" cx="${c.x}" cy="${c.y}" r="${st.view.widthFt * 0.018}"/>`;
      }
    }
    // Vertex handles for selected polygons — every corner is draggable,
    // tappable to select it for Bevel / Delete.
    if (isSel && s.type === "polygon") {
      pts.forEach((c, i) => {
        const isVtxSel = st.selVertex && st.selVertex.shapeId === s.id && st.selVertex.index === i;
        out += `<circle class="plan-vtx${isVtxSel ? " sel" : ""}" data-vertex="${s.id}:${i}" cx="${c.x}" cy="${c.y}" r="${st.view.widthFt * 0.02}"/>`;
      });
      // The bevel pin — ONE gold diamond for the selected corner (or for
      // the selected chamfer face), drawn last so it sits on top.
      out += bevelPinSvg(s, pts);
    }
    return out;
  }

  /** World-units length of `px` screen pixels at the current zoom. */
  function pxToWorld(px) {
    const svg = svgEl();
    const wpx = (svg && svg.clientWidth) || 360;
    return (px * st.view.widthFt) / wpx;
  }

  /**
   * The bevel pin for the selected shape: a gold diamond with a >=44px
   * invisible touch target. On a sharp corner it rests ~20px from the
   * corner along the bisector (clear of the corner handle); on an existing
   * chamfer (selected corner is one of its points, or the chamfer face is
   * selected) it rests on the chamfer midpoint. Mid-drag it follows the
   * drag state and carries the live setback label. One pin at a time —
   * only for the current selection.
   */
  function bevelPinSvg(s, pts) {
    const hitR = pxToWorld(22);
    const rVis = Math.max(pxToWorld(9), st.view.widthFt * 0.016);
    const diamond = (c) => `<polygon class="plan-bevel-pin" points="${c.x},${c.y - rVis} ${c.x + rVis},${c.y} ${c.x},${c.y + rVis} ${c.x - rVis},${c.y}"/>`;
    if (st.drag?.kind === "bevelpin" && st.drag.shapeId === s.id && st.drag.pinPos) {
      const c = st.drag.pinPos;
      return `<g data-bevel-pin="${s.id}">${diamond(c)}<circle class="plan-bevel-pin-hit" cx="${c.x}" cy="${c.y}" r="${hitR}"/><text class="plan-bevel-lab" x="${c.x}" y="${c.y - rVis * 2}">${escHtml(formatFtIn(st.drag.d))}</text></g>`;
    }
    let center = null;
    if (st.selVertex && st.selVertex.shapeId === s.id) {
      const vi = st.selVertex.index;
      const ci = chamferInfo(pts, vi) || chamferInfo(pts, vi - 1);
      center = ci ? ci.midPoint : bevelPinPoint(pts, vi, pxToWorld(20));
    } else if (st.selEdge && st.selEdge.shapeId === s.id) {
      const ci = chamferInfo(pts, st.selEdge.index);
      if (ci) center = ci.midPoint;
    }
    if (!center) return "";
    return `<g data-bevel-pin="${s.id}">${diamond(center)}<circle class="plan-bevel-pin-hit" cx="${center.x}" cy="${center.y}" r="${hitR}"/></g>`;
  }

  /** Existing-chamfer info for the selected corner of a shape, if any. */
  function selVertexBevel(shape) {
    if (!shape || !st.selVertex || st.selVertex.shapeId !== shape.id) return null;
    const pts = shapePoints(shape);
    return chamferInfo(pts, st.selVertex.index) || chamferInfo(pts, st.selVertex.index - 1);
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

  const fmtStat = (v) => (Math.round(v * 10) / 10).toLocaleString("en-US");

  /**
   * The stats line. Floor mode: plan totals on a single line, shown as a
   * small floating chip on the canvas (see statsHtml). Pitch mode: the
   * pitched-area payoff line, shown at the top of the pitch column.
   */
  function statsInner() {
    const p = plan(); if (!p) return "";
    const area = totalArea(p.shapes);
    if (st.mode === "pitch") {
      const latest = p.pitches[p.pitches.length - 1];
      if (area > 0 && latest) {
        const est = pitchedEstimate(area, latest.deg);
        return `Pitched area <strong>${fmtStat(est.pitchedArea)} sq ft</strong> = <strong>${est.squares.toFixed(2)} squares</strong> · at ${escHtml(latest.label || "latest pitch")}`;
      }
      if (area > 0) return `Plan area <strong>${fmtStat(area)} sq ft</strong> · save a pitch reading for pitched area + squares`;
    }
    return `Area <strong>${fmtStat(area)} sq ft</strong> · Perimeter <strong>${fmtStat(totalPerimeter(p.shapes))} ft</strong> · <strong>${p.shapes.length}</strong> shape${p.shapes.length === 1 ? "" : "s"}`;
  }

  /** Floor mode only: the stats line as a floating chip on the canvas.
   *  Absolutely positioned inside the stage — it takes no layout space,
   *  so the canvas never resizes when the numbers change. */
  function statsHtml() {
    return `<div class="plan-stats plan-stats-chip" id="plan-stats">${statsInner()}</div>`;
  }

  /** Header row: [ Plan | Pitch ] segmented control + the Plans button. */
  function headerHtml() {
    const p = plan();
    return `<div class="plan-head">
      <div class="plan-seg" role="group" aria-label="Plan or Pitch">
        <button type="button" data-mode="floor" class="${st.mode === "floor" ? "on" : ""}">Plan</button>
        <button type="button" data-mode="pitch" class="${st.mode === "pitch" ? "on" : ""}">Pitch</button>
      </div>
      <button type="button" id="plan-plans-btn" class="plan-plans-btn" aria-expanded="${st.sheetOpen}">Plans: ${escHtml(p?.name || "Untitled plan")} ${st.sheetOpen ? "▴" : "▾"}</button>
    </div>`;
  }

  /**
   * The Plans sheet — the ONLY home for plan name, address/job, Save, New,
   * the saved-plan list, and Copy Summary. Collapsed unless st.sheetOpen.
   */
  function sheetHtml() {
    const p = plan(); if (!p) return "";
    return `<div class="plan-sheet" id="plan-sheet" ${st.sheetOpen ? "" : "hidden"}>
      <label class="field"><span>Plan name</span><input id="plan-name" type="text" value="${escHtml(p.name)}"></label>
      <label class="field"><span>Address / job</span><input id="plan-address" type="text" value="${escHtml(p.address || "")}" placeholder="123 Main St, OKC"></label>
      <div class="plan-sheet-actions">
        <button type="button" id="plan-save" class="primary">Save plan</button>
        <button type="button" id="plan-new">New plan</button>
        <button type="button" id="plan-copy">Copy summary</button>
      </div>
      <h4>Saved plans</h4>
      ${st.store.plans.map((pl) => `<div class="row"><span>${escHtml(pl.name)}${pl.id === p.id ? " · current" : ""} <span class="muted">${(pl.shapes || []).length} shapes</span></span><span><button type="button" class="tiny" data-loadplan="${pl.id}">Load</button> <button type="button" class="tiny" data-delplan="${pl.id}">Delete</button></span></div>`).join("")}
    </div>`;
  }

  /**
   * THE bottom dock slot (#plan-panel). Selecting is QUIET: a selection
   * shows only a slim one-line bar here — name/face/corner + the two
   * buttons that state needs ([Measurements]/[Edit] and [Delete]). The
   * full editor card (editorHtml) renders ONLY when st.editorOpen is set
   * by those buttons, and every selection change resets it (see
   * onSelectionChange), so the card never auto-opens. A notice takes
   * over the bar briefly (see showNotice). Polygon drawing is an active
   * task, not a selection, so its Close/Cancel controls stay visible in
   * the same slim-bar form factor. Delete shape lives in the slim bar —
   * visible in every selection state, where his thumb already is; there
   * is no separate Delete overlay anymore.
   */
  function panelHtml() {
    const p = plan();
    const vtxShape = p && st.selVertex ? p.shapes.find((s) => s.id === st.selVertex.shapeId) : null;
    const edgeShape = p && st.selEdge ? p.shapes.find((s) => s.id === st.selEdge.shapeId) : null;
    const sel = selected();
    if (st.polyDraft.length) {
      const n = st.polyDraft.length;
      return `<div class="plan-panel slim" id="plan-panel">
        <span class="plan-bar-text">Drawing outline — <strong>${n} point${n === 1 ? "" : "s"}</strong> placed. Tap the canvas to add points${n >= 3 ? ", or tap the first point to close" : ""}.</span>
        <span class="plan-bar-btns">
          ${n >= 3 ? `<button type="button" id="plan-close-poly" class="primary">Close shape</button>` : ""}
          <button type="button" id="plan-cancel-poly">Cancel</button>
        </span></div>`;
    }
    if (st.editorOpen && (vtxShape || edgeShape || sel)) {
      return `<div class="plan-panel" id="plan-panel">${editorHtml(vtxShape, edgeShape, sel)}</div>`;
    }
    if (st.notice) {
      return `<div class="plan-panel slim notice" id="plan-panel"><span class="plan-bar-text">${escHtml(st.notice)}</span></div>`;
    }
    if (vtxShape && st.selVertex) {
      return `<div class="plan-panel slim" id="plan-panel">
        <span class="plan-bar-text"><strong>Corner ${st.selVertex.index + 1}</strong> of ${escHtml(vtxShape.name || "shape")}</span>
        <span class="plan-bar-btns"><button type="button" data-bar-edit>Edit</button><button type="button" class="danger" data-bar-delete>Delete</button></span></div>`;
    }
    if (edgeShape && st.selEdge) {
      const e = shapeEdges(edgeShape)[st.selEdge.index];
      return `<div class="plan-panel slim" id="plan-panel">
        <span class="plan-bar-text"><strong>Face ${st.selEdge.index + 1}</strong> · ${e ? escHtml(formatFtIn(e.length)) : ""}</span>
        <span class="plan-bar-btns"><button type="button" data-bar-edit>Edit</button><button type="button" class="danger" data-bar-delete>Delete</button></span></div>`;
    }
    if (sel) {
      return `<div class="plan-panel slim" id="plan-panel">
        <span class="plan-bar-text"><strong>${escHtml(sel.name || "Shape")}</strong> · ${fmtStat(shapeArea(sel))} sq ft</span>
        <span class="plan-bar-btns"><button type="button" data-bar-edit>Measurements</button><button type="button" class="danger" data-bar-delete>Delete</button></span></div>`;
    }
    return `<div class="plan-panel collapsed" id="plan-panel"><p class="muted plan-hint">Draw a shape, or tap one to select it · 2 fingers zoom/pan</p></div>`;
  }

  /**
   * The full editor card — rendered ONLY on demand (st.editorOpen, set by
   * the slim bar's [Measurements]/[Edit] buttons). Same contents the old
   * always-open card states had: shape = name field + Measurements face
   * list; face = length field + Apply + Extend/Slice; corner = Bevel… /
   * Delete point / gold-pin hint. [✕ Close] returns to the slim bar with
   * the selection kept. Applying an edit in here keeps the card open.
   */
  function editorHtml(vtxShape, edgeShape, sel) {
    let inner = "";
    if (st.notice) inner += `<p class="plan-notice">${escHtml(st.notice)}</p>`;
    if (vtxShape && st.selVertex) {
      const dragD = st.drag?.kind === "bevelpin" ? st.drag.d : null;
      const existBevel = dragD == null ? selVertexBevel(vtxShape) : null;
      const bevelLine = dragD != null
        ? `<p class="muted">Bevel setback: <strong>${escHtml(formatFtIn(dragD))}</strong></p>`
        : existBevel
          ? `<p class="muted">This corner is beveled at <strong>${escHtml(formatFtIn(existBevel.setback))}</strong> — drag the gold pin to change it, all the way in brings the sharp corner back.</p>`
          : "";
      inner += `<p class="muted"><strong>Corner ${st.selVertex.index + 1}</strong> of ${escHtml(vtxShape.name || "shape")}. Drag it to reshape the outline.</p>
        ${bevelLine}
        <div class="actions">
          <button type="button" id="ctx-bevel" class="primary">Bevel…</button>
          <button type="button" id="ctx-del-vertex">Delete point</button>
          <button type="button" id="ctx-close-editor">✕ Close</button>
        </div>
        <p class="muted">or drag the gold pin on the corner</p>`;
    } else if (edgeShape && st.selEdge) {
      const e = shapeEdges(edgeShape)[st.selEdge.index];
      const faceNo = st.selEdge.index + 1;
      inner += `<p class="muted"><strong>Face ${faceNo}</strong> of ${escHtml(edgeShape.name || "shape")} — currently <strong>${e ? escHtml(formatFtIn(e.length)) : ""}</strong>. Type a new length and tap Apply (the next face adjusts). Or drag the edge to extend the outline out (drag inward for a notch).</p>
        <div class="plan-face-edit">
          <label for="ctx-face-len">Face ${faceNo} length (ft)</label>
          <input id="ctx-face-len" type="text" inputmode="decimal" value="${e ? Math.round(e.length * 100) / 100 : ""}" placeholder="${e ? escHtml(formatFtIn(e.length)) : ""}">
          <button type="button" id="ctx-face-apply" class="primary">Apply</button>
        </div>
        <div class="actions">
          <button type="button" id="ctx-extrude">Extend edge…</button>
          <button type="button" id="ctx-slice">Slice edge…</button>
          <button type="button" id="ctx-close-editor">✕ Close</button>
        </div>`;
    } else if (sel) {
      inner += `<label class="field"><span>Shape name</span><input id="plan-shape-name" type="text" value="${escHtml(sel.name || "")}"></label>
        <p class="muted">${escHtml(sel.name || "Shape")} · ${sel.type} · ${shapeArea(sel).toFixed(1)} sq ft · ${shapePerimeter(sel).toFixed(1)} ft perimeter. Tap a face below — or an edge or corner on the drawing — to edit the outline.</p>
        ${facesHtml(sel)}
        <div class="actions">
          <button type="button" id="ctx-close-editor">✕ Close</button>
        </div>`;
    }
    return inner;
  }

  function pitchHtml() {
    const p = plan(); if (!p) return "";
    const r = pitchReadout(st.angleDeg);
    return `
    <div class="plan-pitch">
      <p class="plan-payoff">${statsInner()}</p>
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
          ${headerHtml()}
          ${sheetHtml()}
          <div class="plan-pitch-scroll">
          ${pitchHtml()}
          </div>
        </div>`;
      bindPitch();
      bindCommon();
      return;
    }
    const vb = viewBox();
    st.el.innerHTML = `
    <div class="plan-wrap">
      ${headerHtml()}
      ${sheetHtml()}
      <div class="plan-stage">
        <svg id="plan-svg" viewBox="${vb.x} ${vb.y} ${vb.w} ${vb.h}" preserveAspectRatio="xMidYMid meet" role="application" aria-label="Floor plan canvas">
          ${gridSvg(vb)}
          ${orderedShapes(p).map(shapeSvg).join("")}
          ${draftSvg()}
        </svg>
        <div class="plan-overlay plan-overlay-history">
          <button type="button" id="plan-undo" ${canUndo(st.history) ? "" : "disabled"}>↩ Undo</button>
          <button type="button" id="plan-redo" ${canRedo(st.history) ? "" : "disabled"}>↪ Redo</button>
        </div>
        <div class="plan-overlay plan-overlay-zoom">
          <button type="button" id="plan-zoom-in" aria-label="Zoom in">＋</button>
          <button type="button" id="plan-zoom-out" aria-label="Zoom out">－</button>
          <button type="button" id="plan-fit">Fit</button>
        </div>
        ${statsHtml()}
        <div class="plan-dock">
          ${panelHtml()}
          <div class="plan-tool-pill" role="group" aria-label="Drawing tools">
            <button type="button" data-tool="select" class="${st.tool === "select" ? "on" : ""}">Select</button>
            <button type="button" data-tool="rect" class="${st.tool === "rect" ? "on" : ""}">Rectangle</button>
            <button type="button" data-tool="polygon" class="${st.tool === "polygon" ? "on" : ""}">Polygon</button>
            <button type="button" data-tool="slice" class="${st.tool === "slice" ? "on" : ""}">Slice</button>
          </div>
        </div>
      </div>
    </div>`;
    bindFloor();
    bindCommon();
  }

  function bindCommon() {
    st.el.querySelectorAll("[data-mode]").forEach((b) => {
      b.onclick = () => { st.mode = b.dataset.mode; st.polyDraft = []; st.editorOpen = false; render(); };
    });
    const plansBtn = st.el.querySelector("#plan-plans-btn");
    if (plansBtn) plansBtn.onclick = () => { st.sheetOpen = !st.sheetOpen; st.editorOpen = false; render(); };
    bindSheet();
  }

  /** Bindings for the Plans sheet (name/address/save/new/list/copy). */
  function bindSheet() {
    const p = plan(); if (!p) return;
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
    const nameEl = st.el.querySelector("#plan-name");
    if (nameEl) nameEl.onchange = () => { p.name = nameEl.value.trim() || "Untitled plan"; persist(); render(); };
    const addrEl = st.el.querySelector("#plan-address");
    if (addrEl) addrEl.onchange = () => { p.address = addrEl.value; persist(); };
    const saveBtn = st.el.querySelector("#plan-save");
    if (saveBtn) saveBtn.onclick = () => { persist(); saveBtn.textContent = "Saved ✓"; setTimeout(() => render(), 700); };
    const newBtn = st.el.querySelector("#plan-new");
    if (newBtn) newBtn.onclick = () => {
      const np = emptyPlan(`Plan ${st.store.plans.length + 1}`);
      st.store.plans.unshift(np); st.store.currentId = np.id; st.selectedId = null; st.selEdge = null; st.selVertex = null; st.polyDraft = []; st.editorOpen = false;
      st.sheetOpen = false;
      resetHistory(); // undo history is per-plan shapes; switching plans resets it
      persist(); render();
    };
    st.el.querySelectorAll("[data-loadplan]").forEach((b) => {
      b.onclick = () => { st.store.currentId = b.dataset.loadplan; st.selectedId = null; st.selEdge = null; st.selVertex = null; st.polyDraft = []; st.sheetOpen = false; st.editorOpen = false; resetHistory(); persist(); render(); };
    });
    st.el.querySelectorAll("[data-delplan]").forEach((b) => {
      b.onclick = () => {
        st.store.plans = st.store.plans.filter((pl) => pl.id !== b.dataset.delplan);
        if (!st.store.plans.length) st.store.plans = [emptyPlan()];
        if (!st.store.plans.find((pl) => pl.id === st.store.currentId)) st.store.currentId = st.store.plans[0].id;
        st.selectedId = null; st.selEdge = null; st.selVertex = null; st.editorOpen = false; resetHistory(); persist(); render();
      };
    });
  }

  /** Re-render only the context panel (keeps an in-progress SVG drag alive).
   *  The panel's own scroll position is carried across the swap: a
   *  selection change highlights in place and must never scroll the panel
   *  (or anything else) on the user's behalf. */
  function refreshPanel() {
    const panel = st.el.querySelector("#plan-panel");
    if (!panel) return;
    const prevScroll = panel.scrollTop;
    const tmp = document.createElement("div");
    tmp.innerHTML = panelHtml();
    const fresh = tmp.firstElementChild;
    panel.replaceWith(fresh);
    if (fresh) fresh.scrollTop = prevScroll;
    bindDock();
  }

  /** Everything the dock slot can contain gets bound through here: the
   *  slim bar's buttons, the editor card's controls, and the
   *  Measurements rows. */
  function bindDock() {
    bindContext();
    bindSelPanel();
    bindBar();
  }

  /** The slim selection bar: [Measurements]/[Edit] opens the editor card
   *  (the ONLY place st.editorOpen is set true), [Delete] deletes the
   *  selected shape (or the shape the selected face/corner belongs to). */
  function bindBar() {
    const editBtn = st.el.querySelector("#plan-panel [data-bar-edit]");
    if (editBtn) editBtn.onclick = () => { st.editorOpen = true; refreshPanel(); };
    const delBtn = st.el.querySelector("#plan-panel [data-bar-delete]");
    if (delBtn) delBtn.onclick = () => deleteSelectedShape();
  }

  /** Undo / Redo live as canvas overlays — bind once per render. */
  function bindOverlays() {
    const undoBtn = st.el.querySelector("#plan-undo");
    if (undoBtn) undoBtn.onclick = () => doUndo();
    const redoBtn = st.el.querySelector("#plan-redo");
    if (redoBtn) redoBtn.onclick = () => doRedo();
  }

  /** Refresh the overlays' state (mid-drag safe): Undo/Redo disabled
   *  state. (Delete shape used to be an overlay too — it now lives in
   *  the slim selection bar, rebound with the dock on every refresh.) */
  function refreshOverlays() {
    const undoBtn = st.el.querySelector("#plan-undo");
    if (undoBtn) undoBtn.disabled = !canUndo(st.history);
    const redoBtn = st.el.querySelector("#plan-redo");
    if (redoBtn) redoBtn.disabled = !canRedo(st.history);
  }

  /**
   * Measurements panel: EVERY face of the selected shape as a big tappable
   * row, in outline order. Tapping a row selects that face on the canvas;
   * tapping its length opens an inline editor right in the row (no prompt).
   * The row for the canvas-selected face is highlighted, and vice versa.
   */
  function facesHtml(sel) {
    const faces = shapeFaces(sel);
    if (!faces.length) return "";
    const rows = faces.map((f) => {
      const isOn = st.selEdge && st.selEdge.shapeId === sel.id && st.selEdge.index === f.index;
      const isEditing = isOn && st.editFace && st.editFace.shapeId === sel.id && st.editFace.index === f.index;
      if (isEditing) {
        return `<div class="plan-face-row on editing" data-face-row="${f.index}">
          <span class="plan-face-name">${f.label}</span>
          <input class="plan-face-input" data-face-input type="text" inputmode="decimal" value="${Math.round(f.length * 100) / 100}" aria-label="${f.label} length in feet">
          <button type="button" class="primary" data-face-apply>Apply</button>
          <button type="button" data-face-cancel>Cancel</button>
        </div>`;
      }
      return `<div class="plan-face-row${isOn ? " on" : ""}" data-face-row="${f.index}">
          <span class="plan-face-name">${f.label}</span>
          <button type="button" class="plan-face-len" data-face-edit="${f.index}" aria-label="Edit ${f.label} length">${escHtml(formatFtIn(f.length))}</button>
        </div>`;
    }).join("");
    return `<div class="plan-faces"><h4>Measurements — tap a length to change it</h4>${rows}
      <p class="muted">Setting a face moves its far corner along the face, so the next face's length changes too — the list above always shows the current lengths.</p></div>`;
  }

  /** Select a face (edge) of a shape: canvas highlight, the slim bar and
   *  the Measurements list all read the same selEdge state, so they stay
   *  in sync. Only called from inside the open editor (Measurements rows),
   *  so it deliberately does NOT reset st.editorOpen. */
  function selectFace(shapeId, index) {
    st.selectedId = shapeId;
    st.selEdge = { shapeId, index };
    st.selVertex = null;
    refreshSelectionUi();
  }

  /**
   * Set face `index` of a shape to the typed length — one undo step, using
   * the shared edge-rescale logic. Returns true when the edit was applied.
   */
  function applyFaceLength(shapeId, index, raw) {
    const p = plan(); if (!p) return false;
    const shape = p.shapes.find((s) => s.id === shapeId);
    if (!shape) return false;
    const len = parseLengthInput(raw);
    if (!Number.isFinite(len) || len <= 0) {
      showNotice(`Couldn't read that length — try 12.5 or 12' 6".`);
      render();
      return false;
    }
    snapshotBefore();
    replaceShape(shape, rescaleShapeEdge(shape, index, len));
    st.selectedId = shapeId;
    st.selEdge = { shapeId, index };
    st.selVertex = null;
    st.editFace = null;
    showNotice(`Face ${index + 1} set to ${formatFtIn(len)}.`);
    persist(); render();
    return true;
  }

  /**
   * Focus the open face-length input. ONLY called from the Measurements
   * panel's own length button — a direct tap on the length control whose
   * whole purpose is typing a new length, so the keyboard is expected.
   * NEVER call this (or any .focus()) from a selection path: focusing an
   * input in the panel makes the browser scroll it into view, which is
   * the screen-jump bug this separation exists to prevent.
   */
  function focusFaceInput() {
    const inp = st.el.querySelector(".plan-face-input") || st.el.querySelector("#ctx-face-len");
    if (inp) { inp.focus(); if (inp.select) inp.select(); }
  }

  function bindSelPanel() {
    const shapeName = st.el.querySelector("#plan-shape-name");
    if (shapeName) shapeName.onchange = () => {
      const s = selected(); if (!s) return;
      if (s.name !== shapeName.value) { snapshotBefore(); s.name = shapeName.value; persist(); render(); }
    };
    // Measurements panel rows: tap a row to select that face on the canvas,
    // tap its length to open the inline editor, Apply commits one undo step.
    const sel = selected();
    st.el.querySelectorAll("#plan-panel [data-face-row]").forEach((row) => {
      row.addEventListener("click", (evt) => {
        if (!sel) return;
        if (evt.target.closest("button, input")) return; // buttons/inputs have their own handlers
        selectFace(sel.id, Number(row.dataset.faceRow));
      });
    });
    st.el.querySelectorAll("#plan-panel [data-face-edit]").forEach((b) => {
      b.onclick = () => {
        if (!sel) return;
        const idx = Number(b.dataset.faceEdit);
        st.editFace = { shapeId: sel.id, index: idx };
        selectFace(sel.id, idx);
        focusFaceInput();
      };
    });
    const faceApply = st.el.querySelector("#plan-panel [data-face-apply]");
    if (faceApply) faceApply.onclick = () => {
      if (!sel || !st.editFace) return;
      const inp = st.el.querySelector("#plan-panel .plan-face-input");
      applyFaceLength(sel.id, st.editFace.index, inp ? inp.value : "");
    };
    const faceCancel = st.el.querySelector("#plan-panel [data-face-cancel]");
    if (faceCancel) faceCancel.onclick = () => { st.editFace = null; refreshPanel(); };
    const faceInput = st.el.querySelector("#plan-panel .plan-face-input");
    if (faceInput) faceInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); if (sel && st.editFace) applyFaceLength(sel.id, st.editFace.index, faceInput.value); }
      if (e.key === "Escape") { st.editFace = null; refreshPanel(); }
    });
  }

  /** Light refresh used on selection changes mid-pointer: canvas + panels,
   *  but NOT a full render — a full innerHTML rebuild on pointerdown would
   *  destroy the SVG element that holds the pointer capture and kill the drag. */
  function refreshSelectionUi() {
    refreshSvgOnly();
    refreshPanel();
    refreshOverlays();
  }

  function replaceShape(oldShape, newShape) {
    const p = plan();
    let idx = p.shapes.indexOf(oldShape);
    if (idx < 0 && oldShape?.id) idx = p.shapes.findIndex((s) => s.id === oldShape.id);
    if (idx >= 0) p.shapes[idx] = newShape;
    return newShape;
  }

  function bindContext() {
    const p = plan(); if (!p) return;
    const bevelBtn = st.el.querySelector("#ctx-bevel");
    if (bevelBtn) bevelBtn.onclick = () => {
      const s = p.shapes.find((x) => x.id === st.selVertex?.shapeId);
      if (!s || !st.selVertex) return;
      const raw = window.prompt("Bevel distance from the corner (ft)", "1");
      if (raw == null) return;
      const d = parseLengthInput(raw);
      if (!Number.isFinite(d) || d <= 0) return;
      const poly = rectToPolygon(s);
      const eff = effectiveBevelDistance(poly.points, st.selVertex.index, d);
      snapshotBefore();
      replaceShape(s, bevelCorner(s, st.selVertex.index, d));
      st.selVertex = { shapeId: s.id, index: st.selVertex.index }; // first chamfer point keeps the index
      showNotice(eff < d ? `Bevel clamped to ${Math.round(eff * 100) / 100} ft (half the shorter adjacent edge).` : `Corner beveled at ${eff} ft.`);
      persist(); render();
    };
    const delVtxBtn = st.el.querySelector("#ctx-del-vertex");
    if (delVtxBtn) delVtxBtn.onclick = () => {
      const s = p.shapes.find((x) => x.id === st.selVertex?.shapeId);
      if (!s || !st.selVertex) return;
      if (shapePoints(s).length <= 3) { showNotice("A shape needs at least 3 corners."); render(); return; }
      snapshotBefore();
      replaceShape(s, deleteVertex(s, st.selVertex.index));
      st.selVertex = null;
      onSelectionChange(); // the corner is gone — back to the slim bar
      showNotice("Vertex deleted.");
      persist(); render();
    };
    const extrudeBtn = st.el.querySelector("#ctx-extrude");
    if (extrudeBtn) extrudeBtn.onclick = () => {
      const s = p.shapes.find((x) => x.id === st.selEdge?.shapeId);
      if (!s || !st.selEdge) return;
      const raw = window.prompt("Extend this edge straight out by how many feet? (negative cuts a notch into the outline)", "2");
      if (raw == null) return;
      const d = parseLengthInput(raw);
      if (!Number.isFinite(d) || d === 0) return;
      snapshotBefore();
      replaceShape(s, extrudeEdge(s, st.selEdge.index, snapFt(d)));
      showNotice(`Edge extended ${snapFt(d)} ft. The new outline edges have their own dimensions now.`);
      persist(); render();
    };
    const sliceBtn = st.el.querySelector("#ctx-slice");
    if (sliceBtn) sliceBtn.onclick = () => {
      const s = p.shapes.find((x) => x.id === st.selEdge?.shapeId);
      if (!s || !st.selEdge) return;
      const e = shapeEdges(s)[st.selEdge.index];
      const raw = window.prompt(`Insert a vertex how many feet along this ${e ? formatFtIn(e.length) : ""} edge (from its first corner)?`, e ? String(Math.round(e.length / 2 * 100) / 100) : "");
      if (raw == null) return;
      const d = parseLengthInput(raw);
      if (!Number.isFinite(d) || d <= 0) return;
      const newIdx = st.selEdge.index + 1;
      snapshotBefore();
      replaceShape(s, sliceEdge(s, st.selEdge.index, d));
      st.selEdge = null;
      st.selVertex = { shapeId: s.id, index: newIdx };
      onSelectionChange(); // selection moved to the new corner — slim bar
      showNotice("Edge sliced — drag the new vertex to shape an L or a notch.");
      persist(); render();
    };
    // Face editor's inline length field (replaces the old prompt flow):
    // Apply — or Enter in the field — commits one undo step.
    const ctxApply = st.el.querySelector("#ctx-face-apply");
    if (ctxApply) ctxApply.onclick = () => {
      if (!st.selEdge) return;
      const inp = st.el.querySelector("#ctx-face-len");
      applyFaceLength(st.selEdge.shapeId, st.selEdge.index, inp ? inp.value : "");
    };
    const ctxLen = st.el.querySelector("#ctx-face-len");
    if (ctxLen) ctxLen.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); if (st.selEdge) applyFaceLength(st.selEdge.shapeId, st.selEdge.index, ctxLen.value); }
    });
    // Close the editor card: back to the slim bar, selection kept.
    const editorCloseBtn = st.el.querySelector("#ctx-close-editor");
    if (editorCloseBtn) editorCloseBtn.onclick = () => { st.editorOpen = false; st.editFace = null; refreshPanel(); };
    // Polygon drawing controls live in the panel's drawing state.
    const closeBtn = st.el.querySelector("#plan-close-poly");
    if (closeBtn) closeBtn.onclick = () => finishPolygon();
    const cancelBtn = st.el.querySelector("#plan-cancel-poly");
    if (cancelBtn) cancelBtn.onclick = () => { st.polyDraft = []; render(); };
  }

  function bindFloor() {
    const p = plan();
    st.el.querySelectorAll("[data-tool]").forEach((b) => {
      b.onclick = () => { st.tool = b.dataset.tool; if (st.tool !== "polygon") st.polyDraft = []; st.editorOpen = false; render(); };
    });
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
    bindDock();
    bindOverlays();

    const svg = svgEl();
    if (!svg) return;
    svg.style.touchAction = "none"; // also in CSS: the browser must not hijack canvas gestures

    // Multi-touch state lives on `st`, but a fresh SVG element is bound on
    // every render — start each bind with no fingers down.
    st.pointers = new Map();
    st.nav = null;
    st.navLock = false;

    const relPt = (evt) => {
      const r = svg.getBoundingClientRect();
      return { x: evt.clientX - r.left, y: evt.clientY - r.top };
    };

    /**
     * Roll back an in-progress one-finger operation to its drag-start state
     * (the same snapshot a finished drag would have committed to history —
     * here nothing is pushed, the half-drag simply never happened). A pan
     * restores the view instead. A polygon being drawn has no drag, so its
     * already-placed points are untouched.
     */
    function cancelActiveDrag() {
      const d = st.drag;
      if (!d) return;
      st.drag = null;
      if (d.kind === "pan" && d.origView) st.view = { ...d.origView };
      else if (d.before) p.shapes = cloneShapes(d.before);
      refreshSvgOnly();
    }

    svg.addEventListener("pointerdown", (evt) => {
      st.pointers.set(evt.pointerId, relPt(evt));
      if (st.navLock) return; // leftover finger from a pinch — wait for all fingers up
      if (st.pointers.size === 2) {
        // Second finger down: whatever the first finger was doing is
        // cancelled, and the gesture becomes two-finger navigation —
        // in every tool, no matter what the first finger touched.
        cancelActiveDrag();
        const [q1, q2] = [...st.pointers.values()];
        st.nav = { prev: pinchFromPoints(q1, q2) };
        try { svg.setPointerCapture(evt.pointerId); } catch { /* capture is best-effort */ }
        refreshSvgOnly();
        return;
      }
      if (st.pointers.size > 2) return;
      const w = toWorld(evt);
      const dimEl = evt.target.closest?.("[data-dim]");
      if (dimEl && st.tool === "select") {
        // Tapping a dimension label selects that face — and that is ALL:
        // the slim face bar appears, the editor does NOT open, nothing is
        // focused. (Focusing the panel input here used to make the
        // browser scroll it into view and pop the keyboard, so a plain
        // tap visibly jumped the whole screen; auto-opening the full
        // editor card was the popup wall Joshua called overwhelming.)
        // A selection change is highlight + bar swap ONLY (light refresh —
        // the canvas element, its size, and the view are untouched); the
        // user taps [Edit] in the bar when they want the length field.
        const [sid, ei] = dimEl.dataset.dim.split(":");
        const shape = p.shapes.find((s) => s.id === sid);
        if (!shape) return;
        st.selectedId = sid;
        st.selEdge = { shapeId: sid, index: Number(ei) };
        st.selVertex = null;
        onSelectionChange();
        refreshSelectionUi();
        return;
      }
      // Slice tool: tap near any edge -> drop a vertex at the projected point.
      if (st.tool === "slice") {
        let best = null;
        for (const s of p.shapes) {
          shapeEdges(s).forEach((e) => {
            const proj = projectPointOnEdge(e.a, e.b, w);
            if (proj.t > 0.02 && proj.t < 0.98 && (!best || proj.dist < best.proj.dist)) best = { s, e, proj };
          });
        }
        if (best && best.proj.dist <= Math.max(1, st.view.widthFt * 0.03)) {
          const distFromA = snapFt(best.proj.distFromA);
          const newShape = sliceEdge(best.s, best.e.index, distFromA);
          snapshotBefore();
          replaceShape(best.s, newShape);
          st.selectedId = best.s.id;
          st.selEdge = null;
          st.selVertex = { shapeId: best.s.id, index: best.e.index + 1 };
          onSelectionChange();
          showNotice("Vertex added — drag it to shape an L or a notch, or Bevel it.");
          persist(); render();
        } else {
          showNotice("Slice: tap right on an edge to add a vertex there.");
          render();
        }
        return;
      }
      // Bevel pin: drag it along the corner's bisector to set the chamfer
      // by hand. Checked before the corner handle — the pin is drawn on
      // top of it. The drag captures this pointer, so it never becomes a
      // corner drag / shape drag / pan; a second finger still routes to
      // the pinch-cancel path above (drag.before rolls the preview back).
      const pinEl = evt.target.closest?.("[data-bevel-pin]");
      if (pinEl && st.tool === "select") {
        const sid = pinEl.dataset.bevelPin;
        const s = p.shapes.find((x) => x.id === sid);
        if (s?.type === "polygon") {
          const pts = shapePoints(s);
          // The pin's 44px hit area necessarily overlaps the corner
          // handle(s) it sits next to — a tap landing right ON a corner
          // point is that point's drag, not the pin's (the pin is drawn
          // on top, so the tap target is the pin even over a handle).
          const nearPts = [];
          if (st.selVertex && st.selVertex.shapeId === sid && pts[st.selVertex.index]) nearPts.push({ p: pts[st.selVertex.index], index: st.selVertex.index });
          if (st.selEdge && st.selEdge.shapeId === sid) {
            const ci0 = chamferInfo(pts, st.selEdge.index);
            if (ci0) nearPts.push({ p: pts[ci0.edgeIndex], index: ci0.edgeIndex }, { p: pts[(ci0.edgeIndex + 1) % pts.length], index: (ci0.edgeIndex + 1) % pts.length });
          }
          const nearHit = nearPts.find((q) => Math.hypot(w.x - q.p.x, w.y - q.p.y) < pxToWorld(11));
          if (nearHit) {
            st.selectedId = sid;
            st.selVertex = { shapeId: sid, index: nearHit.index };
            st.selEdge = null;
            st.drag = { kind: "vertex", shapeId: sid, index: nearHit.index, before: cloneShapes(p.shapes) };
            svg.setPointerCapture(evt.pointerId);
            onSelectionChange();
            refreshSelectionUi();
            return;
          }
          let drag = null;
          // Existing chamfer? The pin sits on its midpoint and the drag
          // runs from the reconstructed virtual (sharp) corner.
          let ci = null;
          if (st.selEdge && st.selEdge.shapeId === sid) ci = chamferInfo(pts, st.selEdge.index);
          if (!ci && st.selVertex && st.selVertex.shapeId === sid) ci = chamferInfo(pts, st.selVertex.index) || chamferInfo(pts, st.selVertex.index - 1);
          if (ci) {
            const info = cornerBisector(ci.restoredPoints, ci.edgeIndex);
            if (info) drag = { kind: "bevelpin", mode: "chamfer", shapeId: sid, vertexIndex: ci.edgeIndex, edgeIndex: ci.edgeIndex, origShape: JSON.parse(JSON.stringify(s)), corner: { ...ci.virtualCorner }, dir: info.dir, cosHalf: info.cosHalf, baseT: 0, d: ci.setback, pinPos: { ...ci.midPoint }, before: cloneShapes(p.shapes) };
          } else if (st.selVertex && st.selVertex.shapeId === sid) {
            const info = cornerBisector(pts, st.selVertex.index);
            if (info) {
              const baseT = pxToWorld(20); // the pin's rest offset — resting reads d = 0
              drag = { kind: "bevelpin", mode: "sharp", shapeId: sid, vertexIndex: st.selVertex.index, origShape: JSON.parse(JSON.stringify(s)), corner: { ...info.vertex }, dir: info.dir, cosHalf: info.cosHalf, baseT, d: 0, pinPos: { x: info.vertex.x + info.dir.x * baseT, y: info.vertex.y + info.dir.y * baseT }, before: cloneShapes(p.shapes) };
            }
          }
          if (drag) {
            st.selectedId = sid;
            st.drag = drag;
            svg.setPointerCapture(evt.pointerId);
          }
        }
        return;
      }
      // Vertex handle: select the corner and drag it to reshape the polygon.
      const vertexEl = evt.target.closest?.("[data-vertex]");
      if (vertexEl && st.tool === "select") {
        const [sid, vi] = vertexEl.dataset.vertex.split(":");
        const s = p.shapes.find((x) => x.id === sid);
        if (s?.type === "polygon") {
          st.selectedId = sid;
          st.selVertex = { shapeId: sid, index: Number(vi) };
          st.selEdge = null;
          st.drag = { kind: "vertex", shapeId: sid, index: Number(vi), before: cloneShapes(p.shapes) };
          svg.setPointerCapture(evt.pointerId);
          onSelectionChange();
          refreshSelectionUi();
        }
        return;
      }
      // Edge hit line: select the edge; dragging it EXTENDS the flat outline
      // from that edge (design choice: drag-on-edge = extend, drag-on-interior
      // = move the whole shape).
      const edgeEl = evt.target.closest?.("[data-edge]");
      if (edgeEl && st.tool === "select") {
        const [sid, ei] = edgeEl.dataset.edge.split(":");
        const s = p.shapes.find((x) => x.id === sid);
        if (s) {
          st.selectedId = sid;
          st.selEdge = { shapeId: sid, index: Number(ei) };
          st.selVertex = null;
          const poly = rectToPolygon(s);
          st.drag = { kind: "extrude", shapeId: sid, index: Number(ei), orig: poly, normal: edgeOutwardNormal(poly.points, Number(ei)), a: poly.points[Number(ei)], moved: false, before: cloneShapes(p.shapes) };
          svg.setPointerCapture(evt.pointerId);
          onSelectionChange();
          refreshSelectionUi();
        }
        return;
      }
      const handleEl = evt.target.closest?.("[data-handle]");
      if (handleEl && st.tool === "select") {
        const s = selected();
        if (s?.type === "rect") {
          st.drag = { kind: "resize", handle: Number(handleEl.dataset.handle), startRect: { ...s }, before: cloneShapes(p.shapes) };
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
      // Select tool: element hit first, geometric hit as fallback — a tap
      // that lands on a label or a covered fill still selects the shape whose
      // outline contains the point. The selected shape is drawn on top, so
      // it wins overlaps.
      let hitShape = null;
      const shapeEl = evt.target.closest?.("[data-shape]");
      if (shapeEl) hitShape = p.shapes.find((x) => x.id === shapeEl.dataset.shape) || null;
      if (!hitShape) {
        const sel = selected();
        if (sel && pointInPolygon(w, shapePoints(sel))) hitShape = sel;
        else hitShape = shapeAtPoint(p.shapes, w);
      }
      if (hitShape) {
        st.selectedId = hitShape.id;
        st.selEdge = null; st.selVertex = null;
        st.drag = { kind: "move", shapeId: hitShape.id, start: w, orig: JSON.parse(JSON.stringify(hitShape)), before: cloneShapes(p.shapes) };
        svg.setPointerCapture(evt.pointerId);
        // Light refresh only: a full render() here would rebuild innerHTML,
        // destroy the SVG holding the pointer capture, and kill the drag.
        onSelectionChange();
        refreshSelectionUi();
      } else {
        st.selectedId = null; st.selEdge = null; st.selVertex = null;
        st.drag = { kind: "pan", start: w, origView: { ...st.view } };
        svg.setPointerCapture(evt.pointerId);
        onSelectionChange();
        refreshSelectionUi();
      }
    });

    svg.addEventListener("pointermove", (evt) => {
      if (st.pointers.has(evt.pointerId)) st.pointers.set(evt.pointerId, relPt(evt));
      if (st.nav) {
        // Two-finger navigation: pinch zooms around the fingers' midpoint,
        // moving both fingers pans. One-finger operations stay cancelled.
        if (st.pointers.size === 2) {
          const r = svg.getBoundingClientRect();
          const [q1, q2] = [...st.pointers.values()];
          const nextPinch = pinchFromPoints(q1, q2);
          st.view = pinchTransform(st.view, { w: r.width, h: r.height }, st.nav.prev, nextPinch);
          st.nav.prev = nextPinch;
          refreshSvgOnly();
        }
        return;
      }
      if (st.navLock) return;
      if (!st.drag) return;
      const w = toWorld(evt);
      const d = st.drag;
      if (d.kind === "rect") { d.cur = { x: snapFt(w.x), y: snapFt(w.y) }; refreshSvgOnly(); return; }
      if (d.kind === "pan") {
        st.view.cx = d.origView.cx - (w.x - d.start.x);
        st.view.cy = d.origView.cy - (w.y - d.start.y);
        refreshSvgOnly(); return;
      }
      if (d.kind === "vertex") {
        const s = p.shapes.find((x) => x.id === d.shapeId);
        if (s?.type === "polygon" && s.points[d.index]) {
          s.points[d.index] = { x: snapFt(w.x), y: snapFt(w.y) };
          refreshSvgOnly();
        }
        return;
      }
      if (d.kind === "bevelpin") {
        // Rebuild the preview from the drag-start shape on every move —
        // the bevel is applied fresh to the original (or reconstructed)
        // corner, never stacked on the last preview.
        const s = p.shapes.find((x) => x.id === d.shapeId);
        if (!s) return;
        const res = d.mode === "chamfer" ? applyChamferDrag(d.origShape, d.edgeIndex, w) : applyBevelDrag(d.origShape, d.vertexIndex, w, d.baseT);
        if (!res) return;
        d.d = res.d;
        replaceShape(s, res.shape);
        const along = d.baseT + res.d * d.cosHalf;
        d.pinPos = { x: d.corner.x + d.dir.x * along, y: d.corner.y + d.dir.y * along };
        refreshSvgOnly();
        // Keep the corner card's setback line in step when it changes
        // (panel only — no focus, no scroll, canvas untouched).
        const step = Math.round(res.d * 20);
        if (d.panelStep !== step) { d.panelStep = step; refreshPanel(); }
        return;
      }
      if (d.kind === "extrude") {
        // Dragging a selected edge extends the outline from it: a copy of the edge
        // follows the drag distance along the outward normal (negative =
        // inward notch). Recomputed from the drag-start outline every move,
        // so the preview never accumulates error.
        const dist = snapFt((w.x - d.a.x) * d.normal.x + (w.y - d.a.y) * d.normal.y);
        const s = p.shapes.find((x) => x.id === d.shapeId);
        if (!s) return;
        if (dist === 0) { replaceShape(s, d.orig); refreshSvgOnly(); return; }
        d.moved = true;
        replaceShape(s, extrudeEdge(d.orig, d.index, dist));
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
          snapshotBefore();
          const shape = { id: uidLocal(), type: "rect", name: `Room ${p.shapes.length + 1}`, x: Math.min(d.start.x, d.cur.x), y: Math.min(d.start.y, d.cur.y), w: wdt, h: hgt };
          p.shapes.push(shape);
          st.selectedId = shape.id; // new shapes are auto-selected on creation
          st.tool = "select"; // back to Select so the next tap selects, not draws again
          onSelectionChange(); // auto-select shows the slim bar, not the editor
          persist();
        }
      }
      if (d.kind === "move" || d.kind === "resize" || d.kind === "vertex" || d.kind === "extrude" || d.kind === "bevelpin") {
        // One undo step per drag: push the drag-start snapshot, and only
        // when the drag actually changed the shapes.
        if (d.before && JSON.stringify(d.before) !== JSON.stringify(p.shapes)) pushHistory(st.history, d.before);
        persist();
      }
      if (d.kind === "bevelpin") {
        // Land the selection on what the drag produced: a created chamfer
        // selects its face (the slim face bar shows its length; the full
        // Measurements list is one [Edit] tap away); a drag back to
        // sharp keeps the corner selected.
        const changed = d.before && JSON.stringify(d.before) !== JSON.stringify(p.shapes);
        onSelectionChange();
        st.selectedId = d.shapeId;
        if (d.d > 0) {
          st.selEdge = { shapeId: d.shapeId, index: d.vertexIndex };
          st.selVertex = null;
          showNotice(`Corner beveled at ${formatFtIn(d.d)} — the chamfer face is selected.`);
        } else {
          st.selVertex = { shapeId: d.shapeId, index: d.vertexIndex };
          st.selEdge = null;
          if (changed) showNotice("Sharp corner restored.");
        }
      }
      render();
    };
    const endPointer = (evt) => {
      const wasNav = !!st.nav;
      st.pointers.delete(evt.pointerId);
      if (wasNav) {
        // Pinch over. If a finger is still down it must NOT resume whatever
        // it was doing before the pinch — lock input until all fingers lift.
        if (st.pointers.size < 2) { st.nav = null; st.navLock = st.pointers.size > 0; }
        return;
      }
      if (st.navLock) {
        if (st.pointers.size === 0) st.navLock = false;
        return;
      }
      endDrag();
    };
    svg.addEventListener("pointerup", endPointer);
    svg.addEventListener("pointercancel", endPointer);

    // Desktop: mouse wheel zooms, anchored at the cursor.
    svg.addEventListener("wheel", (evt) => {
      evt.preventDefault();
      const before = toWorld(evt);
      const factor = evt.deltaY < 0 ? 0.9 : 1.1;
      st.view.widthFt = Math.min(MAX_VIEW_FT, Math.max(MIN_VIEW_FT, st.view.widthFt * factor));
      refreshSvgOnly(); // apply the new viewBox so toWorld reads the new scale
      const after = toWorld(evt);
      st.view.cx += before.x - after.x;
      st.view.cy += before.y - after.y;
      refreshSvgOnly();
    }, { passive: false });
  }

  /** Lightweight re-render of just the SVG during drags (avoids rebinding inputs). */
  function refreshSvgOnly() {
    const svg = svgEl(); if (!svg) return;
    const p = plan(); const vb = viewBox();
    svg.setAttribute("viewBox", `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
    svg.innerHTML = `${gridSvg(vb)}${orderedShapes(p).map(shapeSvg).join("")}${draftSvg()}`;
    const stats = st.el.querySelector(".plan-stats");
    if (stats) stats.innerHTML = statsInner();
  }

  function finishPolygon() {
    const p = plan();
    if (st.polyDraft.length < 3) return;
    snapshotBefore();
    const shape = { id: uidLocal(), type: "polygon", name: `Footprint ${p.shapes.length + 1}`, points: st.polyDraft.map((pt) => ({ ...pt })) };
    p.shapes.push(shape);
    st.selectedId = shape.id; // auto-selected on creation
    st.tool = "select";
    st.polyDraft = [];
    onSelectionChange(); // auto-select shows the slim bar, not the editor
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

  // Keyboard: Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z / Ctrl+Y redo,
  // Delete/Backspace deletes the selected shape. Never while typing.
  st._onKey = (e) => {
    if (mounted !== st || st.mode !== "floor") return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.key === "z" || e.key === "Z")) { e.preventDefault(); if (e.shiftKey) doRedo(); else doUndo(); return; }
    if (mod && (e.key === "y" || e.key === "Y")) { e.preventDefault(); doRedo(); return; }
    if ((e.key === "Delete" || e.key === "Backspace") && st.selectedId) { e.preventDefault(); deleteSelectedShape(); }
  };
  document.addEventListener("keydown", st._onKey);

  persist();
  render();
  return { unmount: unmountPlan };
}

// Back-compat alias some callers may prefer.
export const renderPlan = mountPlan;
