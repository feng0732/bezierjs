// Probe 3: call-shape matrix for dimension detection.
import { Bezier } from "../src/bezier.js";

const t = (label, fn) => {
  try {
    const b = fn();
    console.log(label, "=> order:", b.order, "_3d:", JSON.stringify(b._3d), "dims:", b.dims.join("/"),
      "| points:", JSON.stringify(b.points), "| mid:", JSON.stringify(b.get ? safeGet(b) : null));
  } catch (e) {
    console.log(label, "=> THREW", e.constructor.name + ":", e.message);
  }
};
function safeGet(b) {
  try { const p = b.get(0.5); return p === undefined ? "<undefined>" : p; }
  catch (e) { return "get threw: " + e.message; }
}

// flat numeric single-array shapes (the linear test style)
t("flat[] len=4  [0,0,1,1] (2D linear)", () => new Bezier([0, 0, 1, 1]));
t("flat[] len=6  [0,0,1,2,2,0] (2D quadratic)", () => new Bezier([0, 0, 1, 2, 2, 0]));
t("flat[] len=10 (5x2 -> high-order 2D via single-arg loophole)", () => new Bezier([0, 0, 0, 1, 1, 1, 1, 2, 2, 2]));
t("flat[] len=15 (5x3 numbers, single array)", () => new Bezier([0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4]));

// 3D linear via point-array (canonical object form)
t("point[] 2x {x,y,z} (3D linear)", () => new Bezier([{ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }]));
// two positional 3D point objects
t("positional 2x {x,y,z} objects", () => new Bezier({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }));
// uniform 3D cubic object array
t("point[] 4x {x,y,z} uniform (3D cubic)", () => new Bezier([
  { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 2, y: 2, z: 2 }, { x: 3, y: 3, z: 3 }]));
// 3D quadratic via point array (3 uniform z)
t("point[] 3x {x,y,z} uniform (3D quadratic)", () => new Bezier([
  { x: 0, y: 0, z: 0 }, { x: 1, y: 2, z: 1 }, { x: 2, y: 0, z: 2 }]));

// high-order object array but with a trailing extra property w on every point (true homogeneous)
t("point[] 5x {x,y,z,w} (4-component homogeneous)", () => new Bezier([
  { x: 0, y: 0, z: 0, w: 1 }, { x: 1, y: 1, z: 1, w: 2 }, { x: 2, y: 0, z: 2, w: 1 },
  { x: 3, y: 1, z: 3, w: 2 }, { x: 4, y: 0, z: 4, w: 1 }]));

// array-like with forEach but not array?
t("array-like object with forEach", () => new Bezier({ forEach: (fn) => [ {x:0,y:0}, {x:1,y:1} ].forEach(fn) }));

// Number first positional with 6 args starting nonzero (the _3d=undefined wart)
t("positional 6 numeric starting nonzero", () => new Bezier(1, 0, 2, 2, 3, 0));
t("positional 6 numeric starting zero", () => new Bezier(0, 0, 1, 2, 2, 0));

// setRatios on low-order 3D quadratic: rational z handling
const r3 = new Bezier([{ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 2, y: 0, z: 2 }]);
r3.setRatios([1, 2, 1]);
console.log("3D quadratic ratios get(.5):", JSON.stringify(r3.get(0.5)));
