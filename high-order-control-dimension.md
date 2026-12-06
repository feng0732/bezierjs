# 高阶 Bezier 控制网：输入维数判别、控制点展开与有理分支分析

- 仓库：`bezier-js`（`package.json` 版本 `6.1.4`，ESM，分支 `task/481`，基线提交 `4e76729 Create LICENSE.md`）
- 分析日期：2026-12-06
- 分析对象：`src/bezier.js`（包入口 `exports.import`）、`src/utils.js`、`src/poly-bezier.js`；并对照已发布的 `dist/bezier.cjs`（`exports.require`）与文档站副本 `docs/js/bezier.js`
- 方法：逐行阅读实际代码 + 用 Node v24.14.1 直接 import `src/` 运行探测脚本（`analysis-probe/probe.mjs`、`probe2.mjs`、`probe3.mjs`，完整输出 `analysis-probe/out.txt`），所有结论均有实测输出支撑
- 测试基线：`NODE_OPTIONS=--experimental-vm-modules npx jest ./test/` → 10 个套件、33 个用例全部通过（含 `test/general/higher-order.test.js` 的 2D 五控制点与 3D 六控制点用例）

> 本文只做分析与诊断，不改动 `src/`。文中“实测”均来自上述脚本对当前源码的真实调用。

---

## 0. 结论速览

当前代码对**合法的高阶二维/三维点数组**（`new Bezier([{x,y},...])` / `new Bezier([{x,y,z},...])`，≥5 点）的构造、序列化与内部 `get()` 在二维下结果正确，三维下坐标网本身被完整保存；但存在四类与题目关注点直接对应的真实缺陷：

| # | 问题 | 触发输入 | 现状（实测） | 位置 |
|---|------|----------|--------------|------|
| D1 | **高阶三维曲线内部求值丢失 `z`** | ≥5 个点且带 `z`，`0<t<1` | `get(t)` 返回对象只有 `x,y,t`，无 `z`；`derivative/length/curvature/bbox(z)` 连锁退化 | `src/utils.js:164-166` 死分支 |
| D2 | **高阶有理（带权）分支完全缺失** | 任意 ≥5 点曲线调用 `setRatios(n)` | `get(t)` 隐式返回 `undefined`；`getLUT()` 抛 `TypeError: Cannot set properties of undefined (setting 't')`；`bbox()` 抛 `Cannot read properties of undefined (reading 'x')` | `src/utils.js:174-231` 只实现 length 2/3/4 |
| D3 | **混合维数控制网被全局 stride 错误重切**，表现为截断或把第三维/权重吃成坐标 | 点对象 `z` 有无不一致；或位置参数传 2 个 3D 点对象；或 `{x,y,w}` 齐次点 | 构造不报错，得到错位但“自洽”的曲线（见 §5.2 展开流推导与数值） | `src/bezier.js:29-40, 64-78` |
| D4 | **空网、单点、嵌套控制点、`PolyBezier([])` 以底层 TypeError 崩溃**，消息不可诊断 | `new Bezier([])`、`new Bezier()`、`new Bezier([[x,y],...])`、`new Bezier([Bezier,...])`、`new PolyBezier([])` | 分别在 `bezier.js:86`、`bezier.js:210`、`poly-bezier.js:13` 抛 `Cannot read properties of undefined ...`；零参数时抛文案误导性的“Only new Bezier(point[])…” | `src/bezier.js:86,210`；`src/poly-bezier.js:13` |

另有两个公开契约层面的小不一致：

- `this._3d` 在旧版数字位置参数路径上可能是 `0` 或 `undefined` 而非布尔 `false`（`src/bezier.js:64-66` 的短路赋值）；
- 有理求值在二维下返回值恒带 `z: false` 键（`src/utils.js:194,209,227`），与普通二维结果“无 `z` 键”的形状不同；端点捷径还会把 `t` 写回真实控制点对象（`src/utils.js:93,100`），污染 `b.points`。

**已经稳定支持、不应被诊断改造破坏的低阶调用**（实测全部正常，33 个测试覆盖）：

1. 数字位置参数 `new Bezier(x0,y0, x1,y1, x2,y2)`（6 数，二次 2D）、8 数（三次 2D）、9 数（二次 3D）、12 数（三次 3D）；
2. 点对象位置参数 `new Bezier({x,y}, {x,y}, {x,y})`（2–4 个对象，2D/均匀 3D）；
3. 单个数组参数 `new Bezier([{x,y},...])` / `new Bezier([{x,y,z},...])`（2–4 点低阶与 ≥5 点高阶）；
4. 扁平数字数组 `new Bezier([0,0,100,100])`（`test/general/linear.test.js:4` 的既有用法）；
5. 低阶 `setRatios([...])`（2/3/4 点）有理求值，数值与教科书公式一致。

---

## 1. 入口与三条处理链

包的公开入口在 `package.json:7-12`：

```json
"exports": { "import": "./src/bezier.js", "require": "./dist/bezier.cjs" },
"main": "./dist/bezier.cjs"
```

`src/bezier.js` 导出 `Bezier`（`src/bezier.js:23-1009`），并在文件头 `import { utils } from "./utils.js"` 与 `PolyBezier`（`src/bezier.js:9-10`）。与本题相关的三条链是：

1. **构造链**：`Bezier` 构造器把各种入参归一化成扁平数字流 `args`，判定 `_3d`，按 stride 2/3 重切成 `this.points`（`src/bezier.js:24-94`）；
2. **求值链**：`Bezier.prototype.compute(t)` 按 `this.ratios` 是否存在分派到 `utils.computeWithRatios`（有理）或 `utils.compute`（普通）（`src/bezier.js:313-318`）；
3. **派生链**：构造末尾 `update()` 调 `utils.derive(this.points, this._3d)` 生成各阶导数网 `this.dpoints`（`src/bezier.js:201-206`，`src/utils.js:233-251`）。

`dist/bezier.cjs` 是同一源码的 esbuild 打包产物：实测其高阶 2D 中点、高阶 3D 的 `z` 丢失、高阶 ratios 返回 `undefined`、空数组崩溃等行为与 `src/` **完全一致**（§9）。`docs/js/bezier.js` 是文档站自己的快照副本（由 `docs/js/loader.js:60` 以 `import { Bezier } from "./js/bezier.js"` 加载），其中高阶 de Casteljau 的 `z` 行是另一种写错的形态（`docs/js/bezier.js:163` 把整个槽位赋成数字），不属于包入口，分析以 `src/` 为准。

---

## 2. 构造器：输入维数判别与控制点展开

### 2.1 第一步：把入参归一成 `args` 与 `coordlen`（`src/bezier.js:25-40`）

```js
constructor(coords) {
  let args =
    coords && coords.forEach ? coords : Array.from(arguments).slice();
  let coordlen = false;

  if (typeof args[0] === "object") {
    coordlen = args.length;
    const newargs = [];
    args.forEach(function (point) {
      ["x", "y", "z"].forEach(function (d) {
        if (typeof point[d] !== "undefined") {
          newargs.push(point[d]);
        }
      });
    });
    args = newargs;
  }
```

这里有三个关键事实：

1. **“单个数组参数”与“多个位置参数”在此合并**：只要第一个形参 `coords` 带 `forEach`（数组、以及任何数组-like），就直接用它；否则把 `arguments` 收成数组。注意 `new Bezier(p1, p2)` 时 `coords` 只是第一个点对象（普通对象没有 `forEach`），于是 `args = [p1, p2]`。
2. **对象形态的展开是“按键抽取”，只认识 `x/y/z` 三个键，且按 `x→y→z` 顺序追加**。每个点贡献的标量个数取决于它自身定义了几个键，而不是全网统一维数。`w`、`weight`、`r` 等齐次权重键**不在抽取列表中，被静默丢弃**。
3. `coordlen` 记录的是**点对象个数**（展开前的 `args.length`）；扁平数字数组因为 `args[0]` 是 number，整个对象分支不进入，`coordlen` 保持 `false`，后续只能靠标量长度 `len` 判别。

### 2.2 第二步：高阶闸门（`src/bezier.js:42-62`）

```js
let higher = false;
const len = args.length;

if (coordlen) {
  if (coordlen > 4) {
    if (arguments.length !== 1) {
      throw new Error(
        "Only new Bezier(point[]) is accepted for 4th and higher order curves"
      );
    }
    higher = true;
  }
} else {
  if (len !== 6 && len !== 8 && len !== 9 && len !== 12) {
    if (arguments.length !== 1) {
      throw new Error(
        "Only new Bezier(point[]) is accepted for 4th and higher order curves"
      );
    }
  }
}
```

- 对**点对象数组**：≥5 个点时强制要求 `arguments.length === 1`，即高阶只能 `new Bezier([...])`；`new Bezier(p1,...,p5)` 会得到明确的 `Error`。
- 对**数字位置参数**：只接受标量长度恰好 `6/8/9/12`（二次 2D、三次 2D、二次 3D、三次 3D）；其他长度且多参数时抛同一个明确错误（实测 `new Bezier(0,0,0,1,1,1,1,2,2)` 10 个数字位置参数确实抛出）。
- 但有两个“单参数旁路”：
  - `new Bezier([...10 个数字...])`：这是**扁平数字数组**，`args[0]` 是 number，`coordlen=false`；长度 10 不在白名单，可 `arguments.length===1` 使守卫放行，随后按 stride 2 切成 5 个点，**意外得到正确的高阶二维曲线**（实测中点 `{x:0.75,y:1.25}`，与对象数组写法完全一致）。这与 `test/general/linear.test.js:4` 的 `new Bezier([0, 0, 100, 100])` 是同一套“扁平坐标数组”用法。
  - `new Bezier([])`：长度 0 不在白名单，但同样因 `arguments.length===1` 放行，一路走到构造尾部才崩（§5.3）。

`higher` 这个标志此后**只在 `_3d` 判定的第一个析取项里出现一次**（`!higher && (len===9||len===12)`），不参与求值、校验或公开结果——它实际上只是“防止对象数组展开后的标量长度误命中 9/12 启发式”的局部开关。

### 2.3 第三步：三套互相独立的 `_3d` 判定（`src/bezier.js:64-66`）

```js
const _3d = (this._3d =
  (!higher && (len === 9 || len === 12)) ||
  (coords && coords[0] && typeof coords[0].z !== "undefined"));
```

维数由两个析取条件、共三种信号决定：

- **信号 A：展开后标量流长度等于 9 或 12**。这是为“9 个数字 = 3 个 3D 点的二次曲线”“12 个数字 = 4 个 3D 点的三次曲线”准备的，也会作用于**对象展开后的 `newargs` 长度**（见 E3 的误判）。
- **信号 B：原始第一形参 `coords[0].z` 已定义**。注意 `coords` 是构造器的第一个形参，不是归一化后的 `args`：
  - 单数组调用 `new Bezier([...])` 时，`coords` 就是外层数组，`coords[0]` 是第一个点对象 → 首点带 `z` 即判 3D（现有高阶 3D 测试走这条）；
  - 多位置对象调用 `new Bezier(p1, p2, ...)` 时，`coords` 是第一个点对象本身，`coords[0]` 是 `undefined`（点对象没有数字下标）→ 信号 B 恒为假，只能靠信号 A；
  - 数字位置参数且首数字为 `0` 时，`coords && coords[0]` 短路为 `0`，整个表达式的值是 `0`；首数字非零时短路为 `undefined`。因此 `this._3d` 在旧数字路径上的公开值可能是 `0`/`undefined` 而非布尔 `false`（实测 `new Bezier(0,0,1,2,2,0)._3d === 0`，`new Bezier(1,0,2,2,3,0)._3d === undefined`）。所有内部使用都是真值判断，功能不受影响，但 `b._3d === false` 这类严格断言会失败。

**判定只看“长度/首点”，从不检查全网每个点的维数一致性**，这是混合维数事故的根源。

### 2.4 第四步：按全局 stride 重切控制点（`src/bezier.js:68-83`）

```js
const points = (this.points = []);
for (let idx = 0, step = _3d ? 3 : 2; idx < len; idx += step) {
  var point = { x: args[idx], y: args[idx + 1] };
  if (_3d) {
    point.z = args[idx + 2];
  }
  points.push(point);
}
const order = (this.order = points.length - 1);
const dims = (this.dims = ["x", "y"]);
if (_3d) dims.push("z");
this.dimlen = dims.length;
```

展开与重切是**两个独立的、步长可能不一致的过程**：展开阶段每个点按自身键数可变地追加；重切阶段却用一个全网统一的 `step`。于是：

- 合法同维输入：展开流是等宽的，重切得到正确控制网（§5.1）；
- 混合维数输入：展开流宽窄不一，统一 stride 必然错位——多出的 `z` 标量会被挪到相邻点的 `x/y/z` 槽位，尾部还可能切出 `undefined` 坐标（§5.2）；
- 若 `_3d` 误判为真而流是 2D 的，或反之，点的数量和坐标语义同时改变，表现为**控制网被截断（点数变少/order 变小）或第三维/权重被当成 x/y 坐标**。

### 2.5 构造尾部的隐式前提（`src/bezier.js:86-93`）

```js
const aligned = utils.align(points, { p1: points[0], p2: points[order] });
const baselength = utils.dist(points[0], points[order]);
this._linear = aligned.reduce((t, p) => t + abs(p.y), 0) < baselength / 50;
this._lut = []; this._t1 = 0; this._t2 = 1;
this.update();
```

`align`（`src/utils.js:513-524`）立即解引用 `line.p1.x`，`update()` 又调 `computedirection()`（`src/bezier.js:208-212`）：

```js
const angle = utils.angle(points[0], points[this.order], points[1]);
```

它假设 `points[1]` 存在。因此空网（`points[0]` 为 `undefined`）在 `bezier.js:86` 崩溃，单点网在 `bezier.js:210` 崩溃——构造器没有任何前置校验把这两类情况转成带信息的错误。

---

## 3. 高阶求值与“展开”

### 3.1 `utils.compute` 的阶数分支（`src/utils.js:90-172`）

普通求值按 `points.length` 分四段：

- `t === 0 / t === 1`：直接返回 `points[0]` / `points[order]`（`src/utils.js:92-102`）；
- `order === 0`：返回唯一点（`108-111`）；
- `order === 1`：线性插值，`_3d` 时补 `z`（`114-124`）；
- `order < 4`（2/3 阶）：显式 Bernstein 系数，二次时把 `p` 补一个 `ZERO` 占位（`127-154`），`z` 正确处理；
- `order >= 4`：JSON 深拷贝控制网后跑 de Casteljau（`156-171`）。

高阶分支的二维部分是正确的（实测四阶网 `{0/0,0/1,1/1,1/2,2/2}` 在 `t=0.5` 得 `{x:0.75,y:1.25}`，与独立的二项式 Bernstein 计算 `Σ C(4,i)t^i(1-t)^(4-i)P_i` 完全一致；`raise()` 升阶到 5 阶后中点不变）。

### 3.2 高阶三维的 `z` 分支是死代码（D1）

`src/utils.js:157-171`：

```js
const dCpts = JSON.parse(JSON.stringify(points));
while (dCpts.length > 1) {
  for (let i = 0; i < dCpts.length - 1; i++) {
    dCpts[i] = {
      x: dCpts[i].x + (dCpts[i + 1].x - dCpts[i].x) * t,
      y: dCpts[i].y + (dCpts[i + 1].y - dCpts[i].y) * t,
    };
    if (typeof dCpts[i].z !== "undefined") {   // ← 读的是“刚新建的对象”
      dCpts[i].z = dCpts[i].z + (dCpts[i + 1].z - dCpts[i].z) * t;
    }
  }
  dCpts.splice(dCpts.length - 1, 1);
}
```

`dCpts[i]` 在上一行刚被替换成只含 `x,y` 的新对象字面量，所以 `typeof dCpts[i].z` 恒为 `"undefined"`，`z` 插值永远不执行。实测六控制点 3D 五阶网：

```
t=0      keys= x,y,z,t  z=10      （端点捷径，返回原始控制点）
t=0.25   keys= x,y,t      z=undefined
t=0.5    keys= x,y,t      z=undefined
t=0.75   keys= x,y,t      z=undefined
t=1      keys= x,y,z,t  z=15      （端点捷径）
```

仓库自带的 `test/general/higher-order.test.js:34-38` 只断言 `t5.x === 1` 与 `t5.y === 1.5`，没有断言 `z`，所以测试全绿但缺陷被掩盖。连锁实测：

- `b3.derivative(0.5)`（一阶导数网有 5 点、order=4，走进同一高阶分支）→ `{x:2.5,y:2.5,t:0.5}`，无 `z`；
- `b3.dderivative(0.5)`（二阶导数网有 4 点、order=3，走 `<4` 显式分支）→ `{x:0,y:0,t:0.5,z:0}`，`z` 正常——反证只有 `order>=4` 的 de Casteljau 路径有问题；
- `b3.length()` 经 `utils.arcfn`（`src/utils.js:81-88`）对导数取模时因 `d.z === undefined` 而只算 `x/y`，得 `3.7120759711822466`（三维弧长被投影成二维）；
- `b3.curvature(0.5)` 的三维公式读到 `undefined*undefined` 产生 NaN，返回 `{k:null,r:null,dk:null,adk:null}`（`JSON.stringify(NaN) === "null"`）；
- `b3.bbox()` 的 `z` 范围恰好是 `{min:10,max:15}`：因为 `extrema()` 对高阶导数网调 `utils.droots`（`src/utils.js:619-649`）只处理长度 2/3，返回空数组，`getminmax` 最终只采样 `t=0` 与 `t=1`（`src/utils.js:488-511`）。对本例单调 `z` 恰好正确，对 `z` 内部过冲的控制网则会漏掉极值。

### 3.3 端点捷径对公开控制网的写污染

`t===0/1` 分支执行 `points[0].t = 0` / `points[order].t = 1` 后直接返回控制点本身（`src/utils.js:93,100`）。实测一个 5 点网在调用 `get(0)` 前 `b.points[0]` 键为 `['x','y']`，调用后变为 `['x','y','t']`，且 `b.get(0) === b.points[0]` 为同一引用（探测脚本 A 段 `sameRef: true`）。内部 `t` 字段由此进入公开的 `b.points`；而内部 `t∈(0,1)` 的高阶结果来自 `JSON.parse(JSON.stringify(...))` 深拷贝，是全新对象。两类返回的身份与形状不一致，属于“同一套公开结果”需要留意的点。

---

## 4. 有理（带权）分支

### 4.1 入口与唯一的长度校验（`src/bezier.js:177-183, 313-318`）

```js
setRatios(ratios) {
  if (ratios.length !== this.points.length) {
    throw new Error("incorrect number of ratio values");
  }
  this.ratios = ratios;
  this._lut = [];
}

compute(t) {
  if (this.ratios) {
    return utils.computeWithRatios(t, this.points, this.ratios, this._3d);
  }
  return utils.compute(t, this.points, this._3d, this.ratios);
}
```

`setRatios` 只校验**权重个数等于控制点数**，不校验阶数是否被有理求值器支持，也不校验权重是否为有限非负数。全仓库没有任何测试或文档调用 `setRatios`（`test/` 与 `docs/` 中仅库副本自身包含该方法）。

### 4.2 `computeWithRatios` 的系数展开：≤3 阶正确（`src/utils.js:174-231`）

该函数用链式累乘把权重展开成各 Bernstein 基的加权系数 `f_i`：

```js
let f1 = r[0], f2 = r[1], f3 = r[2], f4 = r[3];
f1 *= mt;  f2 *= t;                 // 线性基底的一次展开
if (p.length === 2) { ... }        // 有理线性：Σ r_i B_i^1 P_i / Σ r_i B_i^1

f1 *= mt;  f2 *= 2 * mt;  f3 *= t * t;   // 二次：f1=r0(1-t)^2, f2=2r1t(1-t), f3=r2t^2
if (p.length === 3) { ... }

f1 *= mt;  f2 *= 1.5 * mt;  f3 *= 3 * mt; f4 *= t*t*t; // 三次系数
if (p.length === 4) { ... }
```

逐步展开后系数正好是 `w_i · B_i^n(t)`（三次段的 `f2` 从 `2r1t(1-t)` 再乘 `1.5(1-t)` 得 `3r1t(1-t)^2`，`f3` 从 `r2t²` 乘 `3(1-t)` 得 `3r2t²(1-t)`），分母 `d = Σ f_i`，坐标为 `Σ f_i P_i / d`——即标准有理 Bézier。实测：

- 二次网 `{0/0,1/1,2/0}` + `r=[1,2,1]`，`t=0.5` → `{x:1, y:0.6666666666666666, z:false, t:0.5}`，与手算一致（分母 1.5，y 分子 1）；
- 三次网 `new Bezier(0,0,1,2,2,2,3,0)` + `r=[1,1,1,1]` → 与无权重普通求值完全相同 `{x:1.5,y:1.5}`；
- 3D 二次网 + `r=[1,2,1]` → `{x:1,y:0.6667,z:1}`，有理 `z` 公式正确。

### 4.3 高阶有理分支缺失（D2，本题最关键的功能缺口）

函数只有 `p.length === 2 / 3 / 4` 三个返回点。当 `p.length >= 5` 时，所有累乘仍只作用于 `r[0..3]`（`r[4]` 及以后**从未被读取**），三个 `if` 都不命中，函数走到 `src/utils.js:231` 结束，**隐式返回 `undefined`**。实测五阶网 + 5 个权重：

```
hq = new Bezier([{0,0},{1,1},{2,-1},{3,1},{4,0}])
hq.setRatios([1,2,3,2,1])           // 长度校验通过
hq.get(0.5)                        => undefined
hq.getLUT(10)                     => TypeError: Cannot set properties of undefined (setting 't')
                                   at Bezier.getLUT (src/bezier.js:253)  // p.t = t
hq.bbox()                          => TypeError: Cannot read properties of undefined (reading 'x')
                                   at utils.getminmax (src/utils.js:503)，由 bezier.js:508 调用
hq.get(0) / get(1)                => 同样 undefined（有理路径没有端点捷径）
```

3D 五阶 + `r=[1,1,1,1,1]` 同样返回 `undefined`；即使所有权重都是 1（数学上应退化为普通曲线），`hp.get(0.5)` 仍是 `undefined`，只有 `hp.ratios = undefined` 清除权重后才恢复 `{x:0.75,y:1.25}`。

也就是说：**“高阶工具同时接受带权控制点”在当前代码里只在 `setRatios` 的数量校验层面成立；求值层对 order≥4 没有实现，且失败方式是返回 `undefined` 并让 LUT/bbox 等下游公开方法抛含义不清的 TypeError**，而不是在边界给出“不支持”的诊断。`dist/bezier.cjs` 行为相同（已实测），所以通过 `require("bezier-js")` 的用户也会遇到。

### 4.4 普通坐标与齐次权重展开后的数值差异（专题对比）

同一五阶控制网 `P = [(0,0),(1,1),(2,-1),(3,1),(4,0)]`，`t=0.5`：

| 路径 | 系数展开 | 结果 |
|------|----------|------|
| 普通坐标（无 ratios），`utils.compute` 高阶 de Casteljau | `B_i^4(0.5) = [1,4,6,4,1]/16` | `{x: 2, y: 0.125}`（探测实测） |
| 带权 `r=[1,2,3,2,1]`，**应有**的有理展开 `Σ r_i B_i P_i / Σ r_i B_i` | 加权系数 `f = [0.0625, 0.5, 1.125, 0.5, 0.0625]`，分母 `d=2.25` | `{x: 2, y: -0.05555555555555555}`（即 `y=-1/18`）——独立加权 Bernstein 与“齐次 de Casteljau”两种参考实现一致 |
| 当前库实际 | `computeWithRatios` 无 ≥5 分支 | `undefined` → 下游崩溃 |

差异的本质：普通展开是**仿射组合**（系数和恒为 1，控制网本身就是笛卡尔点）；齐次/有理展开是先把每个点写成 `(w·x, w·y, w·z, w)` 做线性插值、再用插值后的齐次重量相除（投影），权重改变曲线形状（本例中点 y 从 `0.125` 移到 `-0.0556`，x 恰好在对称权重下仍为 2）。构造器对 `{x,y,w}` 形式的输入**没有做这层转换**——`w` 键被丢弃，用户只能另外调用 `setRatios`，而那条路在高阶断链。

### 4.5 有理分支的其他形状/数值问题

- **二维结果多出 `z: false`**：`src/utils.js:194` 等处写死 `z: !_3d ? false : ...`。普通二维结果没有 `z` 键，有理二维结果却恒有 `z === false`（实测 `Object.keys(q.get(0.5)) === ['x','y','z','t']`）。依赖 `'z' in p` 或 `p.z !== undefined` 的代码会把它当作三维点；`utils.pointToString`（`src/utils.js:297-303`）对 `z:false` 会拼出 `"/false"`。
- **权重退化无诊断**：二次网 `r=[0,1,1]` 在 `t=0` 时 `f1 = r0·1 = 0`，分母 `d=0`，坐标为 `0/0 = NaN`，实测返回 `{x:null,y:null,z:false,t:0}`（`JSON.stringify(NaN) → null`）。负权重、`Infinity` 权重同样不校验。

---

## 5. 输入矩阵实测结果

下表所有结果均由 `analysis-probe/probe.mjs` / `probe3.mjs` 实跑得到；错误栈中的行号对应 `src/` 当前文件。

### 5.1 合法输入：全部符合预期（含既有测试）

| 输入形态 | 公开构造结果 | 关键求值 |
|----------|--------------|----------|
| 高阶 2D 点数组 5 点（order 4） | `order=4, dims=['x','y'], _3d=false, points.length=5`，`toString()` 与 `higher-order.test.js` 期望一致 | `get(.5)={x:0.75,y:1.25}`，与 Bernstein 独立计算一致 |
| 高阶 3D 点数组 6 点（order 5） | `order=5, dims=['x','y','z'], _3d=true`；`toString()="[0/0/10, …, 2/3/15]"` | `get(.5)={x:1,y:1.5}`（测试断言值）；**但内部点无 `z`（D1）**；端点 z 正确 |
| 扁平数字数组 `[0,0,100,100]`（linear 测试） | `order=1, _3d=0` | `get(.5)={x:50,y:50}` |
| 扁平数字数组 10 数 `[0,0,0,1,1,1,1,2,2,2]` | 单参数旁路放行，`order=4`，2D 五控制点正确还原 | `get(.5)={x:0.75,y:1.25}` |
| 数字位置参数 6/8/9/12 个 | order 2/3/2/3；9、12 为 `_3d=true` | 9 参 3D 二次中点 `z=1`；12 参 3D 三次中点 `{x:1.5,y:1.5,z:1.5}` |
| 点对象位置参数 2/3/4 个 `{x,y}` | order 1/2/3，`_3d` 为 false/`undefined`（数值正确） | 中点分别 `{.5,.5}`、`{1,1}`、`{1.5,1.5}` |
| 单数组 3/4 个均匀 `{x,y,z}` | 3D 二次/三次，`_3d=true` | 中点 `z=1` / `z=1.5`（走 `<4` 分支，z 正确） |
| 单数组 2 个 `{x,y,z}`（3D 线性） | `order=1,_3d=true`（信号 B 生效） | `get(.5)={x:.5,y:.5,z:.5}` |
| `raise()` 高阶升阶 | 5 点 → 6 点，order 5 | 中点与原曲线一致 |
| 低阶 `setRatios`（2/3/4 点） | `ratios` 挂载、LUT 失效 | 数值正确（§4.2）；全 1 权重等价普通曲线 |
| CJS 产物 `dist/bezier.cjs` 同样输入 | 与 src 全部一致（含 D1/D2/D4） | — |

### 5.2 混合维数输入：静默错位、截断或“权重变坐标”（D3）

**场景 E1：五控制点，首点带 `z`、其余部分带 `z`（ragged，z-first）**

输入：

```js
new Bezier([
  { x: 0, y: 0, z: 10 }, { x: 0, y: 1 },
  { x: 1, y: 1, z: 12 }, { x: 1, y: 2 },
  { x: 2, y: 2, z: 14 },
]);
```

展开流（按 x/y/z 键序追加）长度为 13：

```
[0,0,10, 0,1, 1,1,12, 1,2, 2,2,14]
```

`coordlen=5>4` → `higher=true`（单参数不抛错）；信号 B 见 `coords[0].z=10` → `_3d=true`，stride=3 重切，实测 `b.points`：

```
[ {x:0,y:0,z:10},
  {x:0,y:1,z:1},      // 标量 args[3..5] = 0(p1.x),1(p1.y),1(p2.x)
  {x:1,y:12,z:1},     // args[6..8] = 1(p2.y),12(p2.z),1(p3.x)
  {x:2,y:2,z:2},      // args[9..11] = 2(p3.y),2(p4.x),2(p4.y)
  {x:14,y:undefined,z:undefined} ]  // args[12]=14(p4.z)，越界槽位为 undefined
```

`toString()` → `"[0/0/10, 0/1/1, 1/12/1, 2/2/2, 14/undefined]"`。构造**不抛异常**：`align` 算出 NaN 旋转角、`baselength=NaN`，`_linear = false`（NaN 比较为假），`clockwise = NaN > 0 → false`；后续求值在高阶 de Casteljau 中传播 NaN。用户拿到的是一个“可构造、可序列化、但坐标语义全错”的控制网。

**场景 E2：首点无 `z`、后续点带 `z`（z-later，第三维被吃成坐标）**

```js
new Bezier([
  { x: 0, y: 0 }, { x: 0, y: 1, z: 11 }, { x: 1, y: 1 },
  { x: 1, y: 2, z: 13 }, { x: 2, y: 2 },
]);
```

展开流长度 12：`[0,0, 0,1,11, 1,1, 1,2,13, 2,2]`。信号 B 因 `coords[0].z === undefined` 为假，且 `higher=true` 屏蔽长度启发式 → `_3d=false`，stride=2。实测切成 **6 个二维点（order 5，比意图的 4 阶还多一阶）**：

```
[0/0, 0/1, 11/1, 1/1, 2/13, 2/2]
```

权重式的 `z=11/13` 直接变成 `p[2].x=11`、`p[4].y=13`；`get(0.5)={x:4.125,y:2.875}` 是对错误控制网的“正确”计算。这正是题目所说“把权重当作坐标”。

**场景 E3：四个点对象、仅第二个带 `z`——长度启发式把三次网截断成二次网**

```js
new Bezier([{x:0,y:0}, {x:1,y:0,z:5}, {x:2,y:1}, {x:3,y:1}]);
```

展开流为 `[0,0, 1,0,5, 2,1, 3,1]`，**长度恰为 9**；`coordlen=4` 不触发 `higher`，于是信号 A（`len===9`）判定 `_3d=true`，stride=3，实测只切出 **3 个点、order 从意图的 3 降为 2**：

```
[{x:0,y:0,z:1}, {x:0,y:5,z:2}, {x:1,y:3,z:1}]
```

中点 `{x:0.25,y:3.25,z:1.5}`（二次 Bernstein 自洽结果）。这是“维数判断错误让控制网被截断”最典型的一例：错误不在求值，而在构造期把可变宽度流按 3 切分并套用了 9 标量=3 点的旧布局假设。

**场景 E4：两个 3D 点对象作为位置参数**

```js
new Bezier({x:0,y:0,z:0}, {x:1,y:1,z:1});
```

如 §2.3 所述信号 B 失效、展开长度 6 不命中 9/12 → `this._3d = undefined`，stride=2 把 `[0,0,0,1,1,1]` 切成 3 个二维点 `[{0,0},{0,1},{1,1}]`，3D 线性意图被改成 2D 二次。对照 `new Bezier([{x:0,y:0,z:0},{x:1,y:1,z:1}])`（单数组）则正确得到 3D 线性（§5.1）。

**场景 E5：齐次风格 `{x,y,w}` / `{x,y,z,w}`**

- `new Bezier([{x:0,y:0,w:1}, … 5 点])`：抽取列表只有 x/y/z，`w` 全部丢弃；全网被判为普通 2D 五阶，`get(.5)={x:2,y:0.5}`（与无 w 的同坐标网一致）。
- `new Bezier([{x,y,z,w}×5])`：`z` 被当作第三维保留（`_3d=true`），第 4 键 `w` 仍丢弃；且内部求值丢 `z`（D1）。
- 结论：**库没有任何“内联齐次控制点”入口**；带权只能走 `setRatios` 独立数组，而高阶有理断链（D2）。

### 5.3 空控制网与缺参（D4）

| 调用 | 实测结果 | 崩溃点 / 说明 |
|------|----------|----------------|
| `new Bezier([])` | `TypeError: Cannot read properties of undefined (reading 'x')` | `src/bezier.js:86`，`align` 解引用 `points[0]`；arity 守卫因 `arguments.length===1` 放行 |
| `new Bezier()` | `Error: Only new Bezier(point[]) is accepted for 4th and higher order curves` | `src/bezier.js:57-59`；`len=0` 不在白名单且 `arguments.length=0≠1`。消息指向“高阶写法”，对“空输入”有误导性，但至少是显式 `Error` 而非 TypeError |
| `new Bezier(null)` | `TypeError: Cannot read properties of null (reading 'x')` | `typeof null==='object'` 进入对象分支，`src/bezier.js:34` 回调中读 `null[d]` |
| `new Bezier(undefined)` | `TypeError: … reading 'x'` at `bezier.js:86` | 生成 `{x:undefined,y:undefined}` 单点网后在 align 崩溃 |
| `new PolyBezier()` | 正常：`curves=[]，_3d=false` | `src/poly-bezier.js:11` 的 `if (!!curves)` 守卫 |
| `new PolyBezier([])` | `TypeError: Cannot read properties of undefined (reading '_3d')` | `src/poly-bezier.js:13` `this._3d = this.curves[0]._3d`，空数组无首元素 |

### 5.4 单点与退化控制网

- **单点对象** `new Bezier([{x:1,y:2}])`：构造通过 align/dist（`p1===p2`），在 `computedirection` 读 `points[1].x` 时抛 `TypeError`（`src/bezier.js:210`）。值得注意的是 `utils.compute` 本身有 `order===0` 分支（`src/utils.js:108-111`），即求值层名义上支持常值曲线，但构造器的方向计算使其不可达。
- **完全重合的高阶网** `[{5,5}×5]`：构造成功，`order=4`；`_linear=false`（判据 `sum|aligned y| < baselength/50`，基线长度为 0 时变成 `0 < 0` 为假）。`get(.5)` 经深拷贝 de Casteljau 正确返回 `{x:5,y:5,t:.5}`；`get(0)/get(1)` 返回被附加了 `t` 的原始控制点（§3.3）。
- **共线不等距五控制点** `[0/0,1/1,3/3,4/4,6/6]`：`_linear=true`（对齐后 y 偏差和为 0），`get(.5)={x:2.75,y:2.75}` 正确。退化（零基线、共线）在普通求值路径下都能给出有限公开结果，问题只在 `_linear` 标志与方向角的边界判定。
- **有理退化分母**：见 §4.5，返回 NaN（序列化为 null）而非报错。

### 5.5 嵌套控制点（D4）

| 嵌套形态 | 实测 |
|----------|------|
| `new Bezier([[0,0],[0,1],[1,1],[1,2],[2,2]])`（数组套数组） | 每个内层数组没有 `.x/.y/.z` 属性 → 展开 `newargs=[]`；`coordlen=5>4` 且单参数 → `higher=true` 放行；`points=[]`、`order=-1`；在 `bezier.js:86` 抛与空数组相同的 TypeError |
| `new Bezier([[0,0,10],…]`（三元嵌套数组） | 同上（数组的 `x/y/z` 属性均为 undefined），`bezier.js:86` 崩溃 |
| `new Bezier([new Bezier(…), new Bezier(…)])`（控制点是 Bezier 实例） | Bezier 实例不暴露 `x/y/z`（坐标在 `.points` 里）→ 同样展开为空 → `bezier.js:86` 崩溃 |
| 类数组 `{forEach(fn){…}}` 但无数字下标 | 被当作数组形态进入；`args.length===undefined`、重切循环 `0<undefined` 不执行 → 空网 → `bezier.js:86` 崩溃 |

这些输入在数学上是“嵌套控制点”，但库的公开契约只接受**带 `x/y/z` 键的点对象**或**扁平数字流**；嵌套形态既没有被识别为数组点，也没有得到“point must be `{x,y}`”级别的诊断，而是退化成空网后抛出底层 TypeError。

### 5.6 实测结果总表（按题目关心的类别）

| 类别 | 代表输入 | 构造是否成功 | 公开结果是否可用 | 失败/偏差表现 |
|------|----------|--------------|------------------|----------------|
| 合法高阶 2D | 5×`{x,y}` 数组 | ✅ | ✅ 数值正确 | 无 |
| 合法高阶 3D | 6×`{x,y,z}` 数组 | ✅ | ⚠️ 网与序列化正确；内部 `get` 缺 z（D1） | z 连锁丢失 |
| 合法低阶全部形态 | 6/8/9/12 数字、2–4 点对象、扁平数字数组 | ✅ | ✅ | `_3d` 可能为 0/undefined（类型瑕疵） |
| 合法低阶带权 | 2–4 点 + `setRatios` | ✅ | ✅ 数值正确，2D 多 `z:false` | 权重退化时 NaN |
| 高阶带权 | ≥5 点 + `setRatios` | ✅（仅长度校验） | ❌ `get→undefined`，LUT/bbox 崩溃（D2） | 无“不支持”诊断 |
| 混合维数 ragged | E1–E5 | ✅（不抛错） | ❌ 静默错位/截断/坐标吞并（D3） | 错误数值或 NaN |
| 空网 | `[]` / `new PolyBezier([])` | ❌ TypeError | — | 崩溃点在构造尾部/PolyBezier |
| 缺参/null | `new Bezier()` / `(null)` | ❌ 显式 Error / TypeError | — | 消息或栈不可诊断 |
| 单点 | 1×点对象 | ❌ TypeError | — | `computedirection` 假设 `points[1]` |
| 嵌套点 | 数组套数组 / Bezier 实例 | ❌ TypeError | — | 展开为空后在 align 崩溃 |
| 退化重合/共线 | 全等点 / 共线点 | ✅ | ✅ 求值有限 | `_linear=false`（重合）、端点污染 `t` |

---

## 6. 普通坐标与齐次权重“展开”的差异汇总

题目要求比较两者在展开后的差异，代码里实际存在**两次不同含义的展开**：

1. **构造期的控制点展开**（`bezier.js:29-40` + `68-78`）：
   - 普通坐标对象 `{x,y}`：贡献 2 个标量，按 stride 2 重组；`{x,y,z}`：贡献 3 个标量，首点 z（或流长度 9/12）触发 stride 3。
   - 齐次权重若写成 `{x,y,w}`：抽取器的键白名单是 `x/y/z`，`w` 不产生任何标量；它既不会被当作第 4 维，也不会被识别为权重。若用户把权重塞进第三槽 `{x,y,z}` 风格的 `[x,y,w]` 扁平流，则在 2D/3D 判别中 `w` 会被当成 `z` 或 `y/x` 坐标（E2/E5）。
   - 正确的齐次输入在本库只能拆成“坐标网 + 独立 `ratios`”，构造展开与权重展开是两条互不知道对方维数的通道。

2. **求值期的权重展开**（`utils.js:174-231`）：
   - 普通路径把控制点直接代入 de Casteljau / Bernstein；
   - 有理路径把每个权重累进乘上对应 Bernstein 基，形成 `f_i = w_i B_i`，最后除以 `Σ f_i`。这套展开在 order≤3 与普通路径数值一致（全 1 权重时），在 order≥4 根本没有展开代码。
   - 数学上通用的高阶有理展开应当是“齐次 de Casteljau”：对 `H_i = (w_i·x_i, w_i·y_i[, w_i·z_i], w_i)` 做普通 de Casteljau，再用结果的重量分量相除。我用独立参考实现验证了目标值（§4.4：本例 `{x:2,y:-1/18}`），两种写法（加权 Bernstein 与齐次 de Casteljau）结果一致，可作为后续补全的验收预言。

---

## 7. 对“同一套公开结果”的影响面

题目要求嵌套/退化网沿用同一套公开结果。当前公开面的一致性状况：

- **`b.points` / `b.order` / `b.dims` / `b.dimlen` / `b._3d`**：合法同维输入一致且正确；混合维数下这些字段本身会“自洽地”描述错误重切后的网（如 E3 的 `order=2,dims=[x,y,z]`），调用方无法从公开字段察觉输入 ragged；`_3d` 还可能是 `0/undefined`。
- **`b.toString()`**：只序列化 `this.points`，不经过求值器，因此在 D2 下仍能正常输出控制网字符串（实测 hq 的 `toString()` 正常），但在 E1 这类错位网中会如实输出 `14/undefined` 这类脏数据。
- **`b.get(t)` / `b.compute(t)` / `b.getLUT()`**：普通低阶与高阶 2D 正确；高阶 3D 内部缺 z（D1）；高阶有理返回 undefined 并使 LUT 崩溃（D2）。
- **`b.derivative/dderivative`、`b.length`、`b.curvature`、`b.bbox`、`b.extrema`**：高阶网的根求解只覆盖 2/3 阶导数（`utils.droots`），bbox 实际退化为端点采样；3D 高阶还受 D1 波及（长度变 2D、曲率 NaN）。这些是既有能力边界（`utils.inflections` 里已有 `FIXME: TODO: add in inflection abstraction for quartic+ curves?`，`src/utils.js:717`），但维数/有理问题会让它们在更多输入上静默产出 NaN/null。
- **`PolyBezier`**：`_3d` 取 `curves[0]._3d`（`poly-bezier.js:13`），`addCurve` 用 `||` 合并（`poly-bezier.js:35`）；空构造安全、空数组构造崩溃（D4）。

换言之，**已支持的低阶调用享有完整且一致的公开结果；高阶路径在“纯 2D 普通坐标”上等价可靠，但在“3D 内部求值”和“带权”两个方向上没有兑现与低阶相同的结果契约，异常输入则大多以底层 TypeError/NaN 的形式泄漏**。

---

## 8. 让异常输入保持可诊断、且不改变已支持低阶调用的方案

分析结论是：不需要改动任何现有合法调用的行为，只需在构造期增加一道**形状归一化与显式校验闸门**，并在有理分派处补齐阶数能力边界（或补全高阶有理实现）。建议如下。

### 8.1 明确并固化“保持不变”的接受契约

以下形态必须继续走现有代码路径、数值与现在完全一致（33 个测试 + 本文探测可作为回归集）：

1. `new Bezier(...6|8|9|12 个有限数字)`；
2. `new Bezier(...2|3|4 个 {x,y[,z]} 对象)`；
3. `new Bezier([{x,y[,z]}, …])`，点数 ≥2，且同一张网维数一致；
4. `new Bezier([number, number, …])` 扁平数字数组（含 `[0,0,100,100]` 线性用法；长度按现有 stride 规则解释）；
5. 上述曲线的 `setRatios`（点数 2/3/4）现有有理结果。

### 8.2 在 `src/bezier.js` 构造器内增加边界校验（最小侵入）

在现有归一化得到“点对象列表或数字流”之后、`align`/`computedirection` 之前，加入一个 `validateControlNet`（可放在 `utils.js`），把当前的隐式崩溃/错位换成带索引和实际形态的 `Error`：

- **空网/零参/`null`/`undefined`**：
  `throw new Error("Bezier requires at least 2 control points, but received an empty control net")`（替换 `bezier.js:86` 的 TypeError；`new Bezier()` 现有那条高阶文案可保留给真正的多参高阶数字调用）。
- **单点网**：`throw new Error("a Bezier curve requires at least 2 control points (order >= 1)")`（在 `computedirection` 之前拦截，使 `utils.compute` 的 order=0 分支不必被构造器绕过）。
- **嵌套点 / 非点元素**：检测到元素是数组或 `Bezier` 实例（或没有 `x/y` 数值键）时：
  `throw new Error("control point #${i} must be an object with numeric x and y (and optional z), or a number in a flat coordinate array; nested arrays/Bezier instances are not accepted")`。
  这会把 G1–G3 的 `bezier.js:86` 栈崩溃变成一眼可诊断的边界错误。
- **混合维数（ragged）**：对对象数组逐点统计 `z` 是否为有限数值，要求“全有或全无”；不一致时：
  `throw new Error("mixed dimensions in control net: point #${i} has z while other points do not; use z on every point or on none")`。
  建议**拒绝**而非静默补 0——静默补 0 会改变几何且当前正是事故来源；若未来要支持，应显式提供 `dims` 选项。这样 E1/E2/E3/E4/E5 的错位全部在构造期被拦截。
- **有限性**：`x/y/z` 非有限数（`NaN/Infinity`）时给出含索引的错误，避免 NaN 传播到 `_linear`、`clockwise` 与求值结果。
- **`_3d` 严格布尔化**：把 `src/bezier.js:64-66` 的赋值包成 `Boolean(...)`（或对短路结果做 `=== true` 归一）。内部全部是真值判断，输出只会从 `0/undefined` 变成 `false`，不改变任何计算；这能修复公开属性契约。
- **`PolyBezier([])`**：在 `src/poly-bezier.js:11-14` 增加 `if (curves && curves.length) { this.curves = curves; this._3d = curves[0]._3d; }` 或对空数组显式置 `_3d=false`（与 `new PolyBezier()` 对齐）。

这些校验只对**当前已经崩溃、返回 undefined 或产生错位/NaN 的输入**抛错；对 §8.1 的全部合法形态零影响。

### 8.3 有理分支：二选一，都能消除 D2 的不可诊断性

- **方案 A（最小、立即诊断）**：在 `Bezier.prototype.compute`（`src/bezier.js:313-316`）或 `setRatios` 中增加能力检查：

  ```js
  if (this.ratios && this.points.length > 4) {
    throw new Error("rational (weighted) Bezier curves are currently supported for order 1-3 only (2-4 control points)");
  }
  ```

  并对权重做有限/非负校验、对分母 `d === 0` 抛错（替代 NaN→null）。这样 `getLUT/bbox` 不再以次级 TypeError 失败，错误在用户调用 `setRatios` 或首次 `get` 时即明确。现有低阶有理调用完全不变。

- **方案 B（补全高阶，兑现“高阶同时接受带权控制点”）**：在 `utils.computeWithRatios` 中为 `p.length >= 5` 增加任意阶**齐次 de Casteljau**（与 `utils.compute` 的高阶循环同构）：

  ```js
  // 参考实现（已用独立脚本验证 t=0.5 目标值 {x:2,y:-1/18}）
  const H = points.map((p, i) => ({
    x: ratios[i] * p.x,
    y: ratios[i] * p.y,
    ...(_3d ? { z: ratios[i] * p.z } : {}),
    w: ratios[i],
  }));
  while (H.length > 1) {
    for (let i = 0; i < H.length - 1; i++) {
      H[i] = {
        x: H[i].x + (H[i + 1].x - H[i].x) * t,
        y: H[i].y + (H[i + 1].y - H[i].y) * t,
        ...(_3d ? { z: H[i].z + (H[i + 1].z - H[i].z) * t } : {}),
        w: H[i].w + (H[i + 1].w - H[i].w) * t,
      };
    }
    H.splice(H.length - 1, 1);
  }
  const result = { x: H[0].x / H[0].w, y: H[0].y / H[0].w, t };
  if (_3d) result.z = H[0].z / H[0].w;   // 二维不挂 z 键，与 utils.compute 的二维形状一致
  return result;
  ```

  注意三点：① 必须在**旧点**上读 `z`（避免重蹈 `src/utils.js:164-166` 新建对象读自己的死分支）；② 二维结果建议**不挂 `z` 键**（与普通二维 `compute` 形状对齐），而不是 `z:false`；③ 端点 `t=0/1` 可复用现有捷径并保持“返回新对象/不污染控制点”的选择一致。补全后 `setRatios([1,...,1])` 必须退化为普通高阶结果（实测参考：五阶网全 1 权重 @.5 = `{x:0.75,y:1.25}`），可直接作为回归断言。

- **顺带修复 D1**：把 `src/utils.js:160-166` 的 `z` 插值改为基于迭代前的旧点（例如先算 `nx/ny/nz` 再赋新对象，或在替换前保存 `old = dCpts[i]`），并给 `test/general/higher-order.test.js` 的 3D 用例补充 `z` 断言：该六控制点五阶网的 z 坐标为 `[10..15]`，`t=.5` 时 Bernstein 权重 `[1,5,10,10,5,1]/32`，期望 `z = (10·1+11·5+12·10+13·10+14·5+15·1)/32 = 400/32 = 12.5`（已用独立计算核验；当前实现返回的结果里根本没有 `z` 键）。

### 8.4 建议的回归验证

- 保持 `npm test`（jest 部分；注意 `npm test` 会先跑 `prettier --write` 改写源码格式，分析阶段我只直接运行 `npx jest ./test/`）；
- 新增测试矩阵：合法高阶 2D/3D（断言 z）、高阶 + ratios（方案 B 的参考值或方案 A 的 throws）、ragged 维数 throws、空/单点/嵌套 throws 且消息含索引、`_3d === false` 严格断言、`PolyBezier([])` 行为；
- 用 `analysis-probe/` 下三个脚本的输出作为行为快照，改造后逐项对比“合法输入数值不变、异常输入从 TypeError/NaN 变为明确 Error”。

---

## 9. 验证记录与复现

- 测试：`NODE_OPTIONS=--experimental-vm-modules npx jest ./test/` → `Test Suites: 10 passed, 10 total；Tests: 33 passed, 33 total`。
- 行为探测脚本（本工作区内，可重复运行）：
  - `analysis-probe/probe.mjs`：A–J 全输入矩阵，完整输出 `analysis-probe/out.txt`（366 行）；
  - `analysis-probe/probe2.mjs`：3D z 丢失连锁、低阶对象调用形态、`raise()`、CJS 产物对照、端点污染、有理结果形状；
  - `analysis-probe/probe3.mjs`：扁平数字数组长度矩阵、3D 线性两种调用、`{x,y,z,w}`、类数组、`_3d` 类型、3D 有理。
- 参考数值用 `node --input-type=module` 独立计算（加权 Bernstein 与齐次 de Casteljau 互验）。
- 未修改 `src/`、`test/`、`dist/` 任何受控文件；本报告为唯一要求交付物，探测脚本仅作证据留存。

## 10. 关键代码位置索引

| 主题 | 位置 |
|------|------|
| 构造器与入参归一化 | `src/bezier.js:24-40` |
| 高阶 arity 闸门 | `src/bezier.js:42-62` |
| `_3d` 三信号判定 | `src/bezier.js:64-66` |
| stride 2/3 控制点展开 | `src/bezier.js:68-83` |
| 构造尾部 align/线性判定/update | `src/bezier.js:86-93` |
| `setRatios` 长度校验 | `src/bezier.js:177-183` |
| `compute` 分派有理/普通 | `src/bezier.js:313-318` |
| `getLUT`（D2 次级崩溃点） | `src/bezier.js:240-257`（`p.t=t` 在 253） |
| `computedirection`（单点崩溃点） | `src/bezier.js:208-212`（210） |
| `bbox`/`extrema`/`getminmax` | `src/bezier.js:474-512`；`src/utils.js:488-511` |
| 普通求值分段与高阶 de Casteljau（D1） | `src/utils.js:90-172`（z 死分支 164-166） |
| 有理求值（仅 2/3/4 点） | `src/utils.js:174-231` |
| 导数网生成 | `src/utils.js:233-251` |
| 根求解仅覆盖 2/3 阶 | `src/utils.js:619-649` |
| `PolyBezier` 空集合崩溃 | `src/poly-bezier.js:8-15`（13） |
| 既有高阶测试（未断言 z） | `test/general/higher-order.test.js:18-39` |
| 扁平数字数组既有用法 | `test/general/linear.test.js:4` |
| 包入口/版本 | `package.json:3,7-12` |
| CJS 产物（行为与 src 一致） | `dist/bezier.cjs`（`computeWithRatios` 在 169，`setRatios` 在 808，分派在 913） |
