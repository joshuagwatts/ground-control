import {
  snapFt, formatFtIn, parseLengthInput,
  shapeArea, shapePerimeter, shapeEdges, shapePoints, totalArea, totalPerimeter,
  rescaleShapeEdge, polygonArea, polygonPerimeter,
  rectToPolygon, normalizeShape, normalizePlan, signedPolygonArea,
  edgeOutwardNormal, extrudeEdge, sliceEdge, sliceEdgeAtPoint, projectPointOnEdge,
  bevelCorner, effectiveBevelDistance, deleteVertex,
  cornerBisector, bevelPinPoint, bevelSetbackFromPin, applyBevelDrag, BEVEL_SNAP_FT,
  lineIntersection, chamferInfo, restoreChamferCorner, applyChamferDrag,
  degToPitchX, pitchXToDeg, slopeFactor, roundPitchHalf, classifyPitch,
  pitchReadout, pitchedEstimate, tiltFromOrientation, buildPlanSummary,
  cloneShapes, createHistory, pushHistory, canUndo, canRedo, undoHistory, redoHistory,
  pointInPolygon, shapeAtPoint,
  shapeFaces, pinchFromPoints, pinchTransform, MIN_VIEW_FT, MAX_VIEW_FT,
} from "../www/plan.js";

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function near(a, b, eps = 1e-6) { return Math.abs(a - b) <= eps; }

// snap + formatting / parsing
assert(snapFt(12.3) === 12.5, `snap 12.3 -> ${snapFt(12.3)}`);
assert(snapFt(12.2) === 12, "snap down");
assert(formatFtIn(12.5) === `12' 6"`, `ftin ${formatFtIn(12.5)}`);
assert(formatFtIn(12) === `12' 0"`, "ftin whole");
assert(near(parseLengthInput(`12' 6"`), 12.5), "parse ft-in");
assert(near(parseLengthInput("12.5"), 12.5), "parse decimal");
assert(near(parseLengthInput("12-6"), 12.5), "parse dash");
assert(Number.isNaN(parseLengthInput("abc")), "parse junk NaN");

// rect area / perimeter
const rect = { id: "r1", type: "rect", name: "Living", x: 0, y: 0, w: 12.5, h: 10 };
assert(near(shapeArea(rect), 125), `rect area ${shapeArea(rect)}`);
assert(near(shapePerimeter(rect), 45), `rect perim ${shapePerimeter(rect)}`);
const edges = shapeEdges(rect);
assert(edges.length === 4 && near(edges[0].length, 12.5) && near(edges[1].length, 10), "rect edges");

// polygon area / perimeter (10x10 square as polygon + right triangle)
const square = { id: "p1", type: "polygon", name: "Main Roof", points: [{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:10}] };
assert(near(polygonArea(square.points), 100), "poly square area");
assert(near(polygonPerimeter(square.points), 40), "poly square perim");
const tri = [{x:0,y:0},{x:3,y:0},{x:0,y:4}];
assert(near(polygonArea(tri), 6), "triangle area");
assert(near(polygonPerimeter(tri), 12), "triangle perim 3-4-5");
assert(near(totalArea([rect, square]), 225), "total area");
assert(near(totalPerimeter([rect, square]), 85), "total perim");

// rect edge rescale: top edge (width) and right edge (height)
const rw = rescaleShapeEdge(rect, 0, 20);
assert(near(rw.w, 20) && near(rw.h, 10) && near(rect.w, 12.5), "rect width rescale is pure");
const rh = rescaleShapeEdge(rect, 1, 8);
assert(near(rh.h, 8) && near(rh.w, 12.5), "rect height rescale");

// polygon edge rescale: edge 0 from (0,0)->(10,0) set to 15 moves 2nd point to (15,0)
const pr = rescaleShapeEdge(square, 0, 15);
assert(near(pr.points[1].x, 15) && near(pr.points[1].y, 0), `poly rescale point ${JSON.stringify(pr.points[1])}`);
assert(near(shapeEdges(pr)[0].length, 15), "poly rescaled edge length exact");
assert(near(square.points[1].x, 10), "poly rescale does not mutate original");
// diagonal rescale keeps direction
const diag = { id: "d", type: "polygon", name: "D", points: [{x:0,y:0},{x:3,y:4},{x:6,y:4}] };
const dr = rescaleShapeEdge(diag, 0, 10);
assert(near(shapeEdges(dr)[0].length, 10), "diagonal rescale length");
assert(near(dr.points[1].x, 6) && near(dr.points[1].y, 8), "diagonal rescale direction preserved");

// pitch math: 45deg = 12/12, factor sqrt(2); 26.565deg ~= 6/12
assert(near(degToPitchX(45), 12, 1e-9), `45deg pitch ${degToPitchX(45)}`);
assert(near(slopeFactor(45), Math.SQRT2, 1e-9), "45deg slope factor");
assert(near(slopeFactor(0), 1), "flat slope factor 1");
assert(near(pitchXToDeg(12), 45, 1e-9), "12/12 back to 45deg");
assert(near(pitchXToDeg(degToPitchX(30)), 30, 1e-9), "pitch roundtrip");
assert(roundPitchHalf(6.24) === 6 && roundPitchHalf(6.3) === 6.5 && roundPitchHalf(6.26) === 6.5, "round to nearest 0.5");
const r6 = pitchReadout(pitchXToDeg(6));
assert(r6.x12 === 6 && r6.label === "Standard" && r6.steepCharge === false && r6.lowSlope === false, `6/12 readout ${JSON.stringify(r6)}`);
assert(classifyPitch(4).label === "Low" && classifyPitch(4).lowSlope === true, "4/12 low");
assert(classifyPitch(7).steepCharge === true && classifyPitch(7).label === "Standard", "7/12 steep charge but Standard class");
assert(classifyPitch(10).label === "Steep", "10/12 steep");
const est = pitchedEstimate(1000, 45);
assert(near(est.pitchedArea, 1000 * Math.SQRT2, 1e-6) && near(est.squares, (1000 * Math.SQRT2) / 100, 1e-9), "pitched estimate + squares");

// orientation tilt: flat = 0, beta 30/gamma 0 = 30, beta0/gamma -45 = 45
assert(near(tiltFromOrientation(0, 0), 0), "flat tilt");
assert(near(tiltFromOrientation(30, 0), 30, 1e-9), "beta tilt");
assert(near(tiltFromOrientation(0, -45), 45, 1e-9), "gamma tilt");
assert(tiltFromOrientation(null, 0) === null, "null tilt");

// summary contains dims, totals, pitch, squares
const plan = { name: "Test Job", address: "1 Main St", shapes: [rect], pitches: [{ label: "Main roof", deg: pitchXToDeg(6) }] };
const summary = buildPlanSummary(plan);
assert(summary.includes("Test Job") && summary.includes("1 Main St"), "summary header");
assert(summary.includes("125.0 sq ft"), "summary area");
assert(summary.includes("6/12"), "summary pitch");
assert(summary.includes("squares"), "summary squares");

// --- v2 flat outline ops (extend / slice / bevel) ---------------------------------------------------------------
// rect -> polygon conversion preserves id/name/area
const rp = rectToPolygon(rect);
assert(rp.type === "polygon" && rp.id === "r1" && rp.name === "Living" && rp.points.length === 4, "rect->poly conversion");
assert(near(shapeArea(rp), 125), "rect->poly area preserved");
assert(rect.type === "rect", "rect->poly does not mutate original");

// outward normal: top edge of the square points up (-y), right edge points +x,
// and the same holds for the opposite winding.
assert(near(edgeOutwardNormal(square.points, 0).y, -1), "normal top edge outward");
assert(near(edgeOutwardNormal(square.points, 1).x, 1), "normal right edge outward");
const squareRev = { ...square, points: [...square.points].reverse() };
assert(signedPolygonArea(squareRev.points) < 0, "reversed winding negative");
assert(near(Math.abs(edgeOutwardNormal(squareRev.points, 1).x), 1) || near(Math.abs(edgeOutwardNormal(squareRev.points, 1).y), 1), "reversed winding normal is a unit axis");

// extrude outward: 10-ft top edge x 3 ft -> +30 sq ft, +2 vertices, simple outline
const ex = extrudeEdge(square, 0, 3);
assert(ex.points.length === 6, `extrude +2 vertices -> ${ex.points.length}`);
assert(near(shapeArea(ex), 130), `extrude area 100+30 -> ${shapeArea(ex)}`);
assert(ex.points.some((p) => near(p.y, -3)), "extruded copy sits 3 ft outside");
// extruding a rect auto-converts it
const exRect = extrudeEdge(rect, 2, 2);
assert(exRect.type === "polygon" && exRect.points.length === 6 && near(shapeArea(exRect), 125 + 12.5 * 2), "extrude rect converts + grows");
// inward extrusion (notch): negative distance reduces area by length x |d|
const notch = extrudeEdge(square, 0, -2);
assert(near(shapeArea(notch), 80), `notch area ${shapeArea(notch)}`);
// zero distance is a no-op in area/vertices
assert(extrudeEdge(square, 0, 0).points.length === 4, "extrude 0 no-op");

// slice: insert vertex 4 ft along the 10-ft top edge -> edges 4 + 6, sum = original
const sl = sliceEdge(square, 0, 4);
assert(sl.points.length === 5, "slice +1 vertex");
const slEdges = shapeEdges(sl);
assert(near(slEdges[0].length, 4) && near(slEdges[1].length, 6), `slice split ${slEdges[0].length}+${slEdges[1].length}`);
assert(near(slEdges[0].length + slEdges[1].length, 10), "slice lengths sum to original");
assert(near(shapeArea(sl), 100), "slice keeps area");
// slice at a tapped point projects onto the edge
const slp = sliceEdgeAtPoint(square, 1, { x: 14, y: 3 });
assert(slp.points.some((p) => near(p.x, 10) && near(p.y, 3)), "slice-at-point projects onto edge");
// slice clamps inside the edge
const slc = sliceEdge(square, 0, 99);
assert(shapeEdges(slc)[0].length < 10 && shapeEdges(slc)[0].length > 9, "slice clamps inside edge");

// bevel: 90-degree corner, d=2 -> +1 vertex, chamfer edge = 2*sqrt(2)
const bv = bevelCorner(square, 0, 2);
assert(bv.points.length === 5, `bevel +1 vertex -> ${bv.points.length}`);
const chamfer = shapeEdges(bv).find((e) => near(e.length, 2 * Math.SQRT2, 1e-6));
assert(chamfer, "bevel chamfer length d*sqrt(2) for 90 deg corner");
assert(near(shapeArea(bv), 100 - 2), "bevel cuts the corner triangle (d^2/2)");
// bevel clamping: asking 99 ft on a 10-ft square clamps to 5 (half the edge)
assert(near(effectiveBevelDistance(square.points, 0, 99), 5), "bevel effective distance clamps");
const bvBig = bevelCorner(square, 0, 99);
assert(bvBig.points.every((p) => p.x >= 0 && p.x <= 10 && p.y >= 0 && p.y <= 10), "clamped bevel stays on the shape");

// delete vertex: square -> triangle works; triangle refuses
const del = deleteVertex(square, 0);
assert(del.points.length === 3, "delete vertex square->triangle");
const triShape = { id: "t", type: "polygon", name: "T", points: tri };
assert(deleteVertex(triShape, 0).points.length === 3, "delete vertex refuses below 3");

// v1-format saved plan still loads: JSON round-trip through normalizePlan
const v1raw = JSON.stringify({ id: "old1", name: "V1 Job", address: "9 Oak", shapes: [rect, square], pitches: [{ label: "Main roof", deg: 20 }] });
const v1 = normalizePlan(JSON.parse(v1raw));
assert(v1 && v1.shapes.length === 2 && v1.shapes[0].type === "rect", "v1 plan normalizes, rect stays rect");
assert(near(totalArea(v1.shapes), 225), "v1 plan area preserved");
assert(normalizeShape({ type: "polygon", points: [{ x: 0, y: 0 }] }) === null, "degenerate shape rejected");
const proj = projectPointOnEdge({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 4, y: 7 });
assert(near(proj.distFromA, 4) && near(proj.dist, 7), "projection helper");

// --- v3 selection hit-testing ---------------------------------------------------
// point in polygon: inside / outside a square
assert(pointInPolygon({ x: 5, y: 5 }, square.points) === true, "hit: center of square inside");
assert(pointInPolygon({ x: 15, y: 5 }, square.points) === false, "hit: outside square");
assert(pointInPolygon({ x: -1, y: -1 }, square.points) === false, "hit: corner outside");
// concave L-shape: point in the notch is outside, point in an arm is inside
const lShape = [{x:0,y:0},{x:10,y:0},{x:10,y:4},{x:4,y:4},{x:4,y:10},{x:0,y:10}];
assert(pointInPolygon({ x: 7, y: 7 }, lShape) === false, "hit: L notch is outside");
assert(pointInPolygon({ x: 2, y: 7 }, lShape) === true, "hit: L arm is inside");
assert(pointInPolygon({ x: 7, y: 2 }, lShape) === true, "hit: L base is inside");
// shapeAtPoint: rect support, topmost (last-drawn) wins on overlap, miss = null
const overlap = { id: "ov", type: "rect", name: "Overlap", x: 5, y: 5, w: 10, h: 10 };
assert(shapeAtPoint([square, overlap], { x: 7, y: 7 })?.id === "ov", "hit: topmost shape wins overlap");
assert(shapeAtPoint([square, overlap], { x: 2, y: 2 })?.id === "p1", "hit: uncovered part selects shape below");
assert(shapeAtPoint([square], { x: 50, y: 50 }) === null, "hit: empty space -> null");
assert(shapeAtPoint([], { x: 0, y: 0 }) === null, "hit: no shapes -> null");

// --- v3 undo / redo history -------------------------------------------------------
// round-trip: push A, edit to B, undo -> A, redo -> B
{
  const h = createHistory();
  const a = [rect];
  const b = [rect, square];
  assert(!canUndo(h) && !canRedo(h), "history starts empty");
  assert(undoHistory(h, b) === null && redoHistory(h, a) === null, "empty undo/redo return null");
  pushHistory(h, a); // snapshot BEFORE the edit that produced b
  assert(canUndo(h) && !canRedo(h), "after push: undoable, not redoable");
  const restored = undoHistory(h, b);
  assert(JSON.stringify(restored) === JSON.stringify(a), "undo restores the pre-edit shapes");
  assert(canRedo(h), "after undo: redoable");
  const redone = redoHistory(h, restored);
  assert(JSON.stringify(redone) === JSON.stringify(b), "redo restores the edited shapes");
  assert(canUndo(h) && !canRedo(h), "after redo: undoable again, redo empty");
}
// snapshots are deep clones: mutating live shapes after a push must not leak in
{
  const h = createHistory();
  const live = [{ id: "m", type: "rect", name: "M", x: 0, y: 0, w: 4, h: 4 }];
  pushHistory(h, live);
  live[0].w = 99;
  const restored = undoHistory(h, live);
  assert(restored[0].w === 4, "history snapshot is a deep clone, not a reference");
  assert(restored !== live && restored[0] !== live[0], "cloneShapes returns fresh objects");
}
// a new edit clears the redo stack
{
  const h = createHistory();
  pushHistory(h, [rect]);
  const back = undoHistory(h, [rect, square]);
  assert(canRedo(h), "redo available before new edit");
  pushHistory(h, back); // a fresh edit happens from the undone state
  assert(!canRedo(h), "new edit clears the redo stack");
}
// cap enforced at 100 (and at a custom limit): oldest steps drop off
{
  const h = createHistory();
  for (let i = 0; i < 105; i++) pushHistory(h, [{ id: `s${i}`, type: "rect", name: "", x: i, y: 0, w: 1, h: 1 }]);
  assert(h.past.length === 100, `history cap 100 -> ${h.past.length}`);
  assert(h.past[0][0].id === "s5", "oldest snapshots dropped past the cap");
  const h3 = createHistory(3);
  for (let i = 0; i < 6; i++) pushHistory(h3, []);
  assert(h3.past.length === 3, "custom history cap respected");
}
// delete-then-undo restores the exact shape
{
  const h = createHistory();
  const before = [rect, square];
  pushHistory(h, before); // snapshot taken before the delete commits
  const afterDelete = before.filter((s) => s.id !== "p1");
  assert(afterDelete.length === 1, "delete removed the shape");
  const restored = undoHistory(h, afterDelete);
  assert(JSON.stringify(restored) === JSON.stringify(before), "undo after delete restores both shapes exactly");
  const restoredSquare = restored.find((s) => s.id === "p1");
  assert(restoredSquare && near(shapeArea(restoredSquare), 100), "restored shape is intact");
}
// drag-commit pattern: ONE snapshot per drag (taken at drag start), no matter
// how many pointer-move mutations happen in between -> exactly one undo step
{
  const h = createHistory();
  const startShapes = [{ id: "d1", type: "polygon", name: "D", points: [{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:10}] }];
  const dragBefore = cloneShapes(startShapes); // captured at pointer-down
  const liveShapes = cloneShapes(startShapes);
  for (let i = 1; i <= 20; i++) liveShapes[0].points = liveShapes[0].points.map((pt) => ({ x: pt.x + i * 0.5, y: pt.y })); // 20 moves
  pushHistory(h, dragBefore); // single commit at pointer-up
  assert(h.past.length === 1, "one drag = one history step, not one per move");
  const restored = undoHistory(h, liveShapes);
  assert(JSON.stringify(restored) === JSON.stringify(startShapes), "one undo returns to the drag-start shapes");
  assert(!canUndo(h), "no leftover steps from individual moves");
}

// --- v4 face list (Measurements panel derivation) --------------------------------
// rect: 4 faces in outline order — top, right, bottom, left — labelled Face 1..4
{
  const faces = shapeFaces(rect); // 12.5 x 10 rect
  assert(faces.length === 4, `rect face count ${faces.length}`);
  assert(faces.map((f) => f.label).join(",") === "Face 1,Face 2,Face 3,Face 4", "face labels in outline order");
  assert(faces.map((f) => f.index).join(",") === "0,1,2,3", "face indices in outline order");
  assert(near(faces[0].length, 12.5) && near(faces[1].length, 10) && near(faces[2].length, 12.5) && near(faces[3].length, 10), "rect face lengths top/right/bottom/left");
}
// polygon: one face per point, outline order, lengths match shapeEdges
{
  const faces = shapeFaces(square);
  assert(faces.length === 4 && faces.every((f, i) => near(f.length, 10) && f.index === i), "square faces all 10 ft in order");
  const lFaces = shapeFaces({ id: "L", type: "polygon", name: "L", points: lShape });
  assert(lFaces.length === 6, `L-shape face count ${lFaces.length}`);
  assert(near(lFaces.reduce((n, f) => n + f.length, 0), polygonPerimeter(lShape)), "face lengths sum to the perimeter");
}
// face-length edit on a polygon via the rescale helper: target face exact,
// its FIRST endpoint stays put, the second endpoint slides along the face
{
  // Face 3 of the square is (10,10) -> (0,10); set it to 20 ft.
  const edited = rescaleShapeEdge(square, 2, 20);
  const faces = shapeFaces(edited);
  assert(near(faces[2].length, 20), `edited face length ${faces[2].length}`);
  assert(near(edited.points[2].x, 10) && near(edited.points[2].y, 10), "edited face start point fixed");
  assert(near(edited.points[3].x, -10) && near(edited.points[3].y, 10), "edited face end point slid along the face direction");
  assert(near(edited.points[0].x, 0) && near(edited.points[1].x, 10), "unrelated points untouched");
  // the face list the panel shows is the same derivation the editor applies
  const f0 = shapeFaces(square)[0];
  assert(near(rescaleShapeEdge(square, f0.index, 15).points[1].x, 15), "panel face index drives the rescale");
}

// --- v4 pinch navigation (pure) ---------------------------------------------------
// pinch descriptor: midpoint + distance between the two pointers
{
  const pin = pinchFromPoints({ x: 0, y: 0 }, { x: 30, y: 40 });
  assert(near(pin.midX, 15) && near(pin.midY, 20) && near(pin.dist, 50), "pinch midpoint + distance");
}
const canvas400 = { w: 400, h: 300 };
const view0 = { cx: 25, cy: 20, widthFt: 50 }; // 8 px per foot on a 400px canvas
// world point under a screen point, for anchor assertions
function worldUnder(view, canvas, sx, sy) {
  const ppf = canvas.w / view.widthFt;
  return { x: view.cx + (sx - canvas.w / 2) / ppf, y: view.cy + (sy - canvas.h / 2) / ppf };
}
// pinch zoom-in anchored at the midpoint: the plan point under the midpoint
// is the same before and after
{
  const prev = { midX: 100, midY: 150, dist: 100 };
  const next = { midX: 100, midY: 150, dist: 200 };
  const v1 = pinchTransform(view0, canvas400, prev, next);
  assert(near(v1.widthFt, 25), `pinch 2x zoom width ${v1.widthFt}`);
  const a0 = worldUnder(view0, canvas400, prev.midX, prev.midY);
  const a1 = worldUnder(v1, canvas400, next.midX, next.midY);
  assert(near(a0.x, a1.x, 1e-9) && near(a0.y, a1.y, 1e-9), "pinch anchor point stays under the midpoint");
  assert(near(a0.x, 12.5) && near(a0.y, 20), "anchor math sanity");
}
// pure two-finger move (same spread) = pure pan: scale unchanged, the plan
// follows the fingers (midpoint moves +40,+20 px -> centre moves -5,-2.5 ft)
{
  const prev = { midX: 100, midY: 150, dist: 100 };
  const next = { midX: 140, midY: 170, dist: 100 };
  const v1 = pinchTransform(view0, canvas400, prev, next);
  assert(near(v1.widthFt, 50), "two-finger drag keeps the scale");
  assert(near(v1.cx, 20) && near(v1.cy, 17.5), `two-finger drag pans ${v1.cx},${v1.cy}`);
  const a0 = worldUnder(view0, canvas400, prev.midX, prev.midY);
  const a1 = worldUnder(v1, canvas400, next.midX, next.midY);
  assert(near(a0.x, a1.x, 1e-9) && near(a0.y, a1.y, 1e-9), "panned plan point tracks the fingers");
}
// pinch + pan combined: anchor still holds
{
  const prev = { midX: 200, midY: 150, dist: 80 };
  const next = { midX: 260, midY: 120, dist: 160 };
  const v1 = pinchTransform(view0, canvas400, prev, next);
  assert(near(v1.widthFt, 25), "combined pinch zoom width");
  const a0 = worldUnder(view0, canvas400, prev.midX, prev.midY);
  const a1 = worldUnder(v1, canvas400, next.midX, next.midY);
  assert(near(a0.x, a1.x, 1e-9) && near(a0.y, a1.y, 1e-9), "combined pinch+pan anchor holds");
}
// zoom clamps to the same range as the + / - buttons
{
  const prev = { midX: 200, midY: 150, dist: 10 };
  const zoomIn = pinchTransform(view0, canvas400, prev, { midX: 200, midY: 150, dist: 1000 });
  assert(near(zoomIn.widthFt, MIN_VIEW_FT), `pinch zoom-in clamps at ${MIN_VIEW_FT} ft`);
  const zoomOut = pinchTransform(view0, canvas400, prev, { midX: 200, midY: 150, dist: 1 });
  assert(near(zoomOut.widthFt, MAX_VIEW_FT), `pinch zoom-out clamps at ${MAX_VIEW_FT} ft`);
  // degenerate input is a no-op, not a NaN view
  const noop = pinchTransform(view0, canvas400, prev, { midX: 200, midY: 150, dist: 0 });
  assert(Number.isFinite(noop.cx) && Number.isFinite(noop.widthFt), "zero-distance pinch stays finite");
}

// --- v9 drag-bevel pin (pure) -----------------------------------------------------
const ptsNear = (a, b, eps = 1e-9) => a.length === b.length && a.every((p, i) => near(p.x, b[i].x, eps) && near(p.y, b[i].y, eps));
{
  // 90-degree corner of the square at index 0 = (0,0); neighbours (0,10),(10,0)
  const info = cornerBisector(square.points, 0);
  assert(info, "bisector exists for a square corner");
  assert(near(info.dir.x, Math.SQRT1_2, 1e-9) && near(info.dir.y, Math.SQRT1_2, 1e-9), "90 deg bisector runs at 45 deg into the shape");
  assert(near(info.cosHalf, Math.SQRT1_2, 1e-9), "cos(phi/2) for a 90 deg corner");
  assert(near(info.maxD, 5), "pin drag clamp = half the shorter adjacent edge");
  // pin rest point: offsetFt from the corner along the bisector
  const rest = bevelPinPoint(square.points, 0, 2);
  assert(near(rest.x, Math.SQRT2, 1e-9) && near(rest.y, Math.SQRT2, 1e-9), "pin rest point sits on the bisector");
  // a straight (180 deg) point has no bisector -> no pin
  const straight = [{x:0,y:0},{x:5,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:10}];
  assert(cornerBisector(straight, 1) === null, "straight point: no bisector, no pin");
  // pin dragged onto the chamfer midpoint reads back the exact setback
  const mid3 = { x: 1.5, y: 1.5 }; // midpoint of the d=3 chamfer on corner 0
  const sb = bevelSetbackFromPin(square.points, 0, mid3, 0);
  assert(near(sb.d, 3, 1e-9), `pin at chamfer midpoint -> d=3, got ${sb.d}`);
  // drag-bevel result equals bevelCorner(shape, i, d)
  const dragRes = applyBevelDrag(square, 0, mid3, 0);
  assert(near(dragRes.d, 3, 1e-9), "drag-bevel d");
  assert(ptsNear(dragRes.shape.points, bevelCorner(square, 0, 3).points), "drag-bevel == bevelCorner(d)");
  // sharp-corner rest offset is subtracted: resting reads 0, resting + d along the bisector reads d
  assert(applyBevelDrag(square, 0, rest, 2).d === 0, "pin at rest -> d 0");
  const plus = { x: rest.x + info.dir.x * 3 * info.cosHalf, y: rest.y + info.dir.y * 3 * info.cosHalf };
  assert(near(applyBevelDrag(square, 0, plus, 2).d, 3, 1e-9), "rest offset + drag -> d 3");
  // clamp at maxD
  const far = { x: info.dir.x * 500, y: info.dir.y * 500 };
  const clamped = applyBevelDrag(square, 0, far, 0);
  assert(near(clamped.d, 5), `drag clamps at maxD -> ${clamped.d}`);
  assert(ptsNear(clamped.shape.points, bevelCorner(square, 0, 5).points), "clamped drag == bevelCorner(maxD)");
  // snap-to-0: a tiny drag is a no-op returning the original shape untouched
  const tiny = { x: info.dir.x * 0.1, y: info.dir.y * 0.1 };
  const snapped = applyBevelDrag(square, 0, tiny, 0);
  assert(snapped.d === 0 && snapped.shape === square, "tiny drag snaps to 0, original shape returned");
  assert(BEVEL_SNAP_FT === 0.25, "snap threshold is 0.25 ft");
}
{
  // line intersection: crossing lines meet, parallel lines -> null
  const x = lineIntersection({x:0,y:0},{x:10,y:10},{x:0,y:10},{x:10,y:0});
  assert(near(x.x, 5) && near(x.y, 5), "line intersection at the crossing");
  assert(lineIntersection({x:0,y:0},{x:10,y:0},{x:0,y:5},{x:10,y:5}) === null, "parallel lines -> null (degenerate, no pin)");
  // chamfer detection + virtual corner on a real bevel (square corner 0, d=2)
  const bv2 = bevelCorner(square, 0, 2);
  const ci = chamferInfo(bv2.points, 0);
  assert(ci, "bevelled edge detected as a chamfer");
  assert(near(ci.virtualCorner.x, 0, 1e-9) && near(ci.virtualCorner.y, 0, 1e-9), "virtual corner reconstructed at (0,0)");
  assert(near(ci.setback, 2, 1e-9), `chamfer setback reads back 2 -> ${ci.setback}`);
  assert(near(ci.midPoint.x, 1, 1e-9) && near(ci.midPoint.y, 1, 1e-9), "chamfer midpoint");
  // a plain square edge is NOT a chamfer (its adjacent faces are parallel)
  assert(chamferInfo(square.points, 0) === null, "plain square edge is not a chamfer");
  assert(chamferInfo(square.points, 1) === null, "plain square edge (right) is not a chamfer");
  // restoring puts the sharp corner back — exactly the original square
  const restored = restoreChamferCorner(bv2, 0);
  assert(JSON.stringify(restored.points) === JSON.stringify(square.points), "restore chamfer == original square");
  assert(restoreChamferCorner(square, 0) === null, "restore on a non-chamfer -> null");
  // re-bevel from the existing chamfer: out to d=4, down to d=1, home to sharp
  const up = applyChamferDrag(bv2, 0, { x: 2, y: 2 }); // midpoint of a d=4 chamfer
  assert(near(up.d, 4, 1e-9) && ptsNear(up.shape.points, bevelCorner(square, 0, 4).points), "re-bevel up to d=4");
  const down = applyChamferDrag(bv2, 0, { x: 0.5, y: 0.5 }); // midpoint of a d=1 chamfer
  assert(near(down.d, 1, 1e-9) && ptsNear(down.shape.points, bevelCorner(square, 0, 1).points), "re-bevel down to d=1");
  const sharp = applyChamferDrag(bv2, 0, { x: 0.05, y: 0.05 });
  assert(sharp.d === 0 && JSON.stringify(sharp.shape.points) === JSON.stringify(square.points), "re-bevel dragged home restores the sharp corner");
  assert(applyChamferDrag(square, 0, { x: 1, y: 1 }) === null, "chamfer drag on a non-chamfer -> null");
}

console.log("plan.test.mjs ok");
