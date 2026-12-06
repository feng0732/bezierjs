// Second probe: targeted verifications for the report.
import { Bezier } from "../src/bezier.js";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { Bezier: BezierCjs } = require("../dist/bezier.cjs");

const out = (label, v) => console.log(label, "=>", JSON.stringify(v, (k, val) => (val === undefined ? "<undef>" : val)));
const tryit = (label, fn) => { try { out(label, fn()); } catch (e) { console.log(label, "=> THREW", e.constructor.name, e.message); } };

// 1. high-order 3D interior evaluation: z present?
const b3 = new Bezier([
  { x: 0, y: 0, z: 10 }, { x: 0, y: 1, z: 11 }, { x: 1, y: 1, z: 12 },
  { x: 1, y: 2, z: 13 }, { x: 2, y: 2, z: 14 }, { x: 2, y: 3, z: 15 },
]);
console.log("--- src high-order 3D z propagation ---");
for (const t of [0, 0.25, 0.5, 0.75, 1]) {
  const p = b3.get(t);
  console.log("t=", t, "keys=", Object.keys(p).join(","), "z=", p.z);
}
tryit("b3.derivative(0.5)", () => b3.derivative(0.5));
tryit("b3.dderivative(0.5)", () => b3.dderivative(0.5));
tryit("b3.bbox()", () => b3.bbox());
tryit("b3.curvature(0.5)", () => b3.curvature(0.5));
tryit("b3.length()", () => b3.length());

// 2. low-order object-arg call styles used by tests
console.log("\n--- supported low-order call shapes ---");
tryit("new Bezier(p1obj, p2obj) linear", () => new Bezier({ x: 0, y: 0 }, { x: 1, y: 1 }).get(0.5));
tryit("new Bezier(p1,p2,p3) quadratic objects", () => new Bezier({ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 2, y: 0 }).get(0.5));
tryit("new Bezier(p1..p4) cubic objects", () => new Bezier({ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 3, y: 0 }).get(0.5));
tryit("new Bezier(3d p1..p3 objects)", () => new Bezier({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 2, y: 0, z: 2 }).get(0.5));
tryit("new Bezier(3d p1..p4 objects)", () => new Bezier({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 2, y: 2, z: 2 }, { x: 3, y: 3, z: 3 }).get(0.5));

// 3. raise() round trip on high-order 2D
console.log("\n--- raise / round trip ---");
tryit("b2.raise()", () => {
  const b2 = new Bezier([{ x: 0, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 2 }]);
  const r = b2.raise();
  return { order: r.order, npoints: r.points.length, mid: r.get(0.5), sameCurveMid: b2.get(0.5) };
});

// 4. CJS dist parity for the three key scenarios
console.log("\n--- dist/bezier.cjs parity ---");
tryit("CJS high-order 2D mid", () => {
  const b = new BezierCjs([{ x: 0, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 2 }]);
  return { order: b.order, mid: b.get(0.5) };
});
tryit("CJS high-order 3D mid keys", () => {
  const b = new BezierCjs([
    { x: 0, y: 0, z: 10 }, { x: 0, y: 1, z: 11 }, { x: 1, y: 1, z: 12 },
    { x: 1, y: 2, z: 13 }, { x: 2, y: 2, z: 14 }, { x: 2, y: 3, z: 15 },
  ]);
  const p = b.get(0.5);
  return { _3d: b._3d, keys: Object.keys(p), z: p.z };
});
tryit("CJS high-order + ratios", () => {
  const b = new BezierCjs([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: -1 }, { x: 3, y: 1 }, { x: 4, y: 0 }]);
  b.setRatios([1, 2, 3, 2, 1]);
  return b.get(0.5);
});
tryit("CJS empty array", () => new BezierCjs([]));

// 5. endpoint mutation of stored control points
console.log("\n--- endpoint shortcut mutation ---");
const bm = new Bezier([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }, { x: 3, y: 1 }, { x: 4, y: 0 }]);
console.log("before get(0): p0 keys", Object.keys(bm.points[0]));
bm.get(0);
console.log("after get(0):  p0 keys", Object.keys(bm.points[0]), "p0.t=", bm.points[0].t);
bm.get(1);
console.log("after get(1):  p4 keys", Object.keys(bm.points[4]), "p4.t=", bm.points[4].t);

// 6. rational result shape in 2D (z:false key) and LUT usage
console.log("\n--- rational result shape ---");
const q = new Bezier([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }]);
q.setRatios([1, 2, 1]);
const rp = q.get(0.5);
console.log("rational 2D result keys:", Object.keys(rp), "z=", rp.z, "pointToString via utils?");
tryit("q.getLUT(5) rational low-order", () => q.getLUT(5).map(p => ({ x: +p.x.toFixed(4), y: +p.y.toFixed(4), z: p.z })));

// 7. what does a uniformly-weighted-by-ratio high order look like with ratios all 1?
//    (ratios equal weights should reduce to ordinary curve IF the branch existed)
console.log("\n--- ratios all-ones on high order (would equal plain compute) ---");
const hp = new Bezier([{ x: 0, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 2 }]);
hp.setRatios([1, 1, 1, 1, 1]);
console.log("plain mid:", hp.compute ? "(dispatch uses ratios now)" : "");
tryit("hp.get(0.5) with all-ones ratios", () => hp.get(0.5));
hp.ratios = undefined;
tryit("hp.get(0.5) after clearing ratios", () => hp.get(0.5));
