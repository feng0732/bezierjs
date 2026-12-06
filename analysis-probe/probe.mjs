// Scratch probe for high-order control-dimension analysis.
// Imports the project's own src entry (the package "exports.import" target).
import { Bezier } from "../src/bezier.js";

const section = (name) => console.log("\n=== " + name + " ===");
const show = (label, fn) => {
  try {
    const r = fn();
    console.log(label, "=>", JSON.stringify(r, (k, v) => (v === undefined ? "<undefined>" : v), 2));
  } catch (e) {
    console.log(label, "=> THREW:", e.constructor.name + ":", e.message);
    console.log("   at", (e.stack.split("\n")[2] || "").trim());
  }
};

// ---------- A. legal high-order 2D (5 points, order 4) ----------
section("A. legal high-order 2D point[] (5 pts)");
const b2 = new Bezier([
  { x: 0, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 2 },
]);
console.log("order=", b2.order, "dims=", b2.dims, "dimlen=", b2.dimlen, "_3d=", b2._3d,
  "coordlen-path points.length=", b2.points.length);
console.log("points=", JSON.stringify(b2.points));
show("b2.get(0.5)", () => b2.get(0.5));
show("b2.get(0) [reference?]", () => { const p = b2.get(0); return { sameRef: p === b2.points[0], p }; });
show("b2.get(1) [reference?]", () => { const p = b2.get(1); return { sameRef: p === b2.points[4], p }; });
// independent Bernstein check at t=0.5 for order 4
{
  const P = b2.points, t = 0.5, mt = 0.5, n = 4;
  const bin = [1, 4, 6, 4, 1];
  let x = 0, y = 0;
  for (let i = 0; i <= n; i++) {
    const B = bin[i] * Math.pow(t, i) * Math.pow(mt, n - i);
    x += B * P[i].x; y += B * P[i].y;
  }
  console.log("independent Bernstein midpoint:", { x, y });
}

// ---------- B. legal high-order 3D (6 points) ----------
section("B. legal high-order 3D point[] (6 pts with z)");
const b3 = new Bezier([
  { x: 0, y: 0, z: 10 }, { x: 0, y: 1, z: 11 }, { x: 1, y: 1, z: 12 },
  { x: 1, y: 2, z: 13 }, { x: 2, y: 2, z: 14 }, { x: 2, y: 3, z: 15 },
]);
console.log("order=", b3.order, "dims=", b3.dims, "_3d=", b3._3d);
console.log("points=", JSON.stringify(b3.points));
show("b3.get(0.5)", () => b3.get(0.5));
show("b3.toString()", () => b3.toString());

// ---------- C. weighted / rational branch ----------
section("C. rational branch via setRatios");
const q = new Bezier([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }]);
q.setRatios([1, 2, 1]);
show("quadratic ratios [1,2,1] get(0.5)", () => q.get(0.5));
// expected rational: numerator weights r_i B_i; at .5 B=[.25,.5,.25]; f = [.25, 1.0, .25], d=1.5
// x = (0 + 1.0*1 + .25*2)/1.5 = 1.5/1.5 = 1 ; y = (0 + 1*1 + 0)/1.5 = 0.6667
show("quadratic ratios get(0.25)", () => q.get(0.25));

const c = new Bezier(0, 0, 1, 2, 2, 2, 3, 0);
c.setRatios([1, 1, 1, 1]);
show("cubic ratios all 1 get(0.5) vs normal", () => {
  c.ratios = undefined;
  const normal = c.get(0.5);
  c.setRatios([1, 1, 1, 1]);
  const rat = c.get(0.5);
  return { normal, rat };
});

show("setRatios wrong length on high-order", () => {
  const b = new Bezier([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }, { x: 4, y: 0 }]);
  b.setRatios([1, 1, 1]);
  return "setRatios accepted (no throw); ratios=" + JSON.stringify(b.ratios);
});

section("C2. HIGH-ORDER + ratios (5 pts, 5 weights)");
const hq = new Bezier([
  { x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: -1 }, { x: 3, y: 1 }, { x: 4, y: 0 },
]);
hq.setRatios([1, 2, 3, 2, 1]);
console.log("hq.ratios=", JSON.stringify(hq.ratios), "hq._3d=", hq._3d, "order=", hq.order);
show("hq.get(0.5) [computeWithRatios no order>=4 branch]", () => hq.get(0.5));
show("hq.getLUT(10) [calls compute then sets p.t]", () => hq.getLUT(10));
show("hq.toString() [still works, uses this.points only]", () => hq.toString());
show("hq.bbox() [extrema -> dpoints; getminmax -> curve.get]", () => hq.bbox());

section("C3. high-order 3D + ratios");
const hq3 = new Bezier([
  { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 2, y: 0, z: 2 },
  { x: 3, y: 1, z: 3 }, { x: 4, y: 0, z: 4 },
]);
hq3.setRatios([1, 1, 1, 1, 1]);
show("hq3.get(0.5)", () => hq3.get(0.5));

// ---------- D. homogeneous-style {x,y,w} points ----------
section("D. homogeneous-style points {x,y,w} (weight in 3rd slot, no z)");
show("new Bezier([{x:0,y:0,w:1},...])", () => {
  const h = new Bezier([
    { x: 0, y: 0, w: 1 }, { x: 1, y: 1, w: 2 }, { x: 2, y: 0, w: 1 },
    { x: 3, y: 1, w: 2 }, { x: 4, y: 0, w: 1 },
  ]);
  return { order: h.order, _3d: h._3d, dims: h.dims, points: h.points, getHalf: h.get(0.5) };
});

// ---------- E. mixed dimensions ----------
section("E1. mixed: first point HAS z, later points lack z (5-point net)");
show("mixed z-first", () => {
  const m = new Bezier([
    { x: 0, y: 0, z: 10 },
    { x: 0, y: 1 },
    { x: 1, y: 1, z: 12 },
    { x: 1, y: 2 },
    { x: 2, y: 2, z: 14 },
  ]);
  return { order: m.order, _3d: m._3d, dims: m.dims, points: m.points, toString: m.toString() };
});

section("E2. mixed: first point LACKS z, later points have z");
show("mixed z-later", () => {
  const m = new Bezier([
    { x: 0, y: 0 },
    { x: 0, y: 1, z: 11 },
    { x: 1, y: 1 },
    { x: 1, y: 2, z: 13 },
    { x: 2, y: 2 },
  ]);
  return { order: m.order, _3d: m._3d, dims: m.dims, points: m.points, toString: m.toString(), mid: m.get(0.5) };
});

section("E3. mixed within a low-order call: cubic 4 pts, one z");
show("cubic-like 4 pts with z only on p1", () => {
  const m = new Bezier([
    { x: 0, y: 0 }, { x: 1, y: 0, z: 5 }, { x: 2, y: 1 }, { x: 3, y: 1 },
  ]);
  return { order: m.order, _3d: m._3d, points: m.points, mid: m.get(0.5) };
});

// ---------- F. empty / missing / degenerate nets ----------
section("F1. new Bezier([])");
show("empty array", () => new Bezier([]));

section("F2. new Bezier() no args");
show("no args", () => new Bezier());

section("F3. new Bezier(null)");
show("null", () => new Bezier(null));

section("F4. singleton point net");
show("one point object", () => new Bezier([{ x: 1, y: 2 }]));

section("F5. degenerate high-order: all points identical");
show("5 coincident points", () => {
  const d = new Bezier([
    { x: 5, y: 5 }, { x: 5, y: 5 }, { x: 5, y: 5 }, { x: 5, y: 5 }, { x: 5, y: 5 },
  ]);
  return { order: d.order, _linear: d._linear, points: d.points, getHalf: d.get(0.5), get0: d.get(0), get1: d.get(1) };
});

section("F6. degenerate collinear high-order");
show("5 collinear points (unequal spacing)", () => {
  const d = new Bezier([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 3, y: 3 }, { x: 4, y: 4 }, { x: 6, y: 6 }]);
  return { _linear: d._linear, mid: d.get(0.5) };
});

// ---------- G. nested control points ----------
section("G1. array-of-arrays nested points [[x,y],...]");
show("nested arrays 5 pairs", () => new Bezier([[0, 0], [0, 1], [1, 1], [1, 2], [2, 2]]));

section("G2. nested arrays with triples [[x,y,z],...]");
show("nested arrays 5 triples", () => new Bezier([[0, 0, 10], [0, 1, 11], [1, 1, 12], [1, 2, 13], [2, 2, 14]]));

section("G3. nested: points that are Bezier instances");
show("array of Bezier curves as 'points'", () => {
  const inner = [new Bezier(0, 0, 1, 0, 2, 0), new Bezier(0, 1, 1, 1, 2, 1)];
  return new Bezier(inner);
});

// ---------- H. flat-arg arity diagnostics (supported low-order calls) ----------
section("H. flat numeric args (legacy low-order call shapes)");
show("linear 4 args", () => { const b = new Bezier(0, 0, 1, 1); return { order: b.order, _3d: b._3d, mid: b.get(0.5) }; });
show("quadratic 6 args", () => { const b = new Bezier(0, 0, 1, 2, 2, 0); return { order: b.order, _3d: b._3d, mid: b.get(0.5) }; });
show("cubic 8 args", () => { const b = new Bezier(0, 0, 1, 2, 2, 2, 3, 0); return { order: b.order, _3d: b._3d }; });
show("3D quadratic 9 args", () => { const b = new Bezier(0, 0, 0, 1, 1, 1, 2, 0, 2); return { order: b.order, _3d: b._3d, mid: b.get(0.5) }; });
show("3D cubic 12 args", () => { const b = new Bezier(0,0,0, 1,1,1, 2,2,2, 3,3,3); return { order: b.order, _3d: b._3d, mid: b.get(0.5) }; });
show("high-order as flat 10 numeric args (should throw explicit)", () => new Bezier(0,0, 0,1, 1,1, 1,2, 2,2));
show("single point-array with coordlen<=4 but weird length? [{x:1}] only x", () => {
  const b = new Bezier([{ x: 1 }]);
  return { points: b.points, order: b.order };
});

// ---------- I. ratio edge: zero weight causing 0/0 ----------
section("I. rational degenerate denominator");
show("quadratic ratios [0,1,1] at t=0 (r0=0 -> d=0)", () => {
  const b = new Bezier([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }]);
  b.setRatios([0, 1, 1]);
  return b.get(0);
});
show("setRatios wrong length throws", () => {
  const b = new Bezier(0, 0, 1, 1, 2, 0);
  b.setRatios([1, 2]);
});

// ---------- J. poly-bezier with empty ----------
section("J. PolyBezier edge cases");
const { PolyBezier } = await import("../src/poly-bezier.js");
show("new PolyBezier()", () => { const p = new PolyBezier(); return { curves: p.curves, _3d: p._3d }; });
show("new PolyBezier([]) then bbox()", () => { const p = new PolyBezier([]); return { _3d: p._3d, bbox: p.bbox() }; });
