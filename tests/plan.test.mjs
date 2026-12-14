import {
  snapFt, formatFtIn, parseLengthInput,
  shapeArea, shapePerimeter, shapeEdges, totalArea, totalPerimeter,
  rescaleShapeEdge, polygonArea, polygonPerimeter,
  degToPitchX, pitchXToDeg, slopeFactor, roundPitchHalf, classifyPitch,
  pitchReadout, pitchedEstimate, tiltFromOrientation, buildPlanSummary,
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

console.log("plan.test.mjs ok");
