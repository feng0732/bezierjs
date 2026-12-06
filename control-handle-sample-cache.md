# 控制柄拖动后采样表（LUT）生命周期与缓存失效分析

> 分析对象：`bezierjs` 6.1.4（当前分支 `task/468`，工作区干净）
> 分析方式：通读 `src/`、`docs/` 实际代码，并用 Node ESM 脚本对 `src/bezier.js`、`docs/js/bezier.js`、`dist/bezier.cjs` 做了可复现的运行时验证（脚本位于 `/tmp/lut-audit.mjs`、`/tmp/lut-audit2.mjs`，未写入仓库）。
> 验证基线：`NODE_OPTIONS=--experimental-vm-modules npx jest ./test/` → **10 个套件、33 个测试全部通过**（但测试中没有任何对 `Bezier.prototype.on` 的覆盖）。

---

## 1. 结论速览（TL;DR）

1. **当前随仓库发布的曲线编辑器接线（`docs/js/interaction.js` + `docs/js/loader.js` + `docs/index.html`）在拖动时不会复用旧采样表。** 拖动每一帧的顺序是：原地改写控制柄对象坐标（`interaction.js:57-58`）→ 无条件调用 `curve.update()`（`interaction.js:59`）→ `update()` 执行 `this._lut = []`（`src/bezier.js:203`）→ 重绘回调里的 `getLUT()` 因数组为空而重建。运行时实验确认：拖动后 `getLUT()` 返回**新数组**，其中采样点与 `compute(t)` 的新几何完全一致，`project()` 结果跟随新曲线。
2. 但 LUT 缓存本身是**单槽、仅以数组长度为键**的缓存，失效完全依赖两条外部机制：`update()` 主动清空，以及 `getLUT()` 入口的 `verify()` 坐标摘要（`coordDigest()`）比对。排查发现该失效链存在 **3 个可被实际触发的陈旧缓存缺口**（无分隔符摘要碰撞、`ratios` 不在摘要内、外部长期持有 LUT 数组/端点别名）和 **1 个会直接抛错的碰撞查询 bug（`on()`）**。这些问题在“编辑器总是调用 `update()`”的标准接线里被第一道防线掩盖，但任何“直接改 `curve.points` 后只调查询”的编辑器/应用都会命中。
3. **文档站实际加载的 `docs/js/bezier.js` 是一份陈旧的自包含打包副本**，其缓存键是 `this._lut.length === steps`（`docs/js/bezier.js:1208`），而源码与 `dist/` 正确写法是 `=== steps + 1`（`src/bezier.js:243`、`dist/bezier.cjs:859`）。后果是该副本**同参数调用永远缓存不命中、每一帧都重建采样表**（性能回退；也正因“永远重建”，意外掩盖了摘要碰撞/`ratios` 两类陈旧问题）。
4. **绘制主曲线的 `drawCurve()` 不走 LUT**，它每次直接用 `curve.points` 调 Canvas 原生 `quadraticCurveTo/bezierCurveTo`（`docs/js/code-example.js:80-104`），所以控制柄拖动时曲线描边和骨架始终是新的；会“来自旧曲线”的只有 **LUT 派生绘制**（`getLUT(16)` 示例的采样圆点、`project` 示例的投影点/连线、以及应用自行使用 `on()` 的命中判定）。
5. **闭合曲线**：库没有原生 closed 曲线概念，闭合形状只能由 `PolyBezier` 多段拼接或“首尾坐标重合的单条 Bezier”表达。`PolyBezier` 自身无缓存、每次聚合重算；但每个分段 `Bezier` 各自持有 `_lut/dpoints`，多段共享同一节点时，单个控制柄控制器只更新一个实例，兄弟分段的缓存/导数不会被通知，闭合接缝会撕裂或出现新旧混合表。
6. **高阶曲线（order ≥ 4）**：LUT 的生成、缓存键、失效语义与二/三阶完全一致（走 de Casteljau，`src/utils.js:156-171`），实测 5 点曲线拖动后重建、重复调用命中缓存；差异在成本（每样本 `JSON.parse(JSON.stringify(points))` 深拷贝）和周边功能（文档渲染器只画 2/3 阶、`split()` 对非二次曲线硬编码三次索引），这些不改变 LUT 生命周期结论。

---

## 2. 编辑器调用链与采样表生命周期

### 2.1 事件接线（实际代码）

`docs/js/loader.js:20-29` 把每个 `<script type="text/beziercode">` 中的示例代码包成模块，并为每个 canvas 安装交互：

```js
var curve = ${code};                       // 例如 new Bezier(100,25,...)
var code = new CodeExample(${idx});
code.draw = draw.bind(code);
handleInteraction(code.getCanvas(), curve).onupdate = evt => {
  code.reset();                            // 清 canvas（cvs.width = cvs.width）
  code.draw(evt);                          // 执行示例自己的 draw 闭包
};
code.draw();                               // 首次静态绘制
```

`docs/js/interaction.js` 的关键事实：

- 第 10 行 `var lpts = curve.points;`：一次性捕获**同一个点数组引用**；拖动时改的就是 `curve.points[i]` 里的对象本身。
- `mousedown`（`interaction.js:22-34`）：遍历全部点，命中半径 10px 时记录 `mp = p`（点对象引用）、`cx/cy = p.x/p.y`。多个点同时命中时 **`forEach` 中后者覆盖前者**（重合控制柄只能抓到最后一个）。
- `mousemove`（`interaction.js:36-61`）：
  - 未按下时也会执行 `return handler.onupdate(evt)`（第 51-53 行）——所以**鼠标悬停也会每帧重绘**，`project` 示例的投影线随鼠标移动；
  - 拖动中：`ox = evt.offsetX - mx`（`mx` 是 mousedown 时的外层坐标；第 43 行 forEach 回调里的 `var mx` 是回调局部变量，不遮蔽外层），随后
    ```js
    mp.x = cx + ox; mp.y = cy + oy;   // 57-58：原地改写，绝对定位 = 抓取点初值 + 位移
    curve.update();                   // 59：失效 _lut、重建 dpoints、重算 clockwise
    handler.onupdate();               // 60：loader 包装 → reset + draw(evt)
    ```
- `mouseup`（`interaction.js:63-68`）只置 `moving=false`，不再触发重绘。

`docs/index.html` 中与采样表直接相关的两个可拖动示例：

- `#getLUT`（`index.html:134-151`）：draw 里 `var LUT = curve.getLUT(16); LUT.forEach(p => this.drawCircle(p,2));`
- `#project`（`index.html:565-597`）：draw 里 `var p = curve.project({x: evt.offsetX, y: evt.offsetY}); this.drawLine(p, mouse);`

其余示例（构造、get、derivative、normal、extrema、bbox、hull、split、reduce、arcs、scale、outline、intersects 等）的 draw 不直接消费 `_lut`。

### 2.2 `Bezier._lut` 的状态机（`src/bezier.js`）

```
构造函数 (24-94)
  this._lut = [];            // 第 90 行
  this.update();             // 第 93 行：_lut=[] + derive(points) + computedirection()
                             // 注意：构造期不设置 this._print，也不计算后保留任何 LUT

首次 getLUT(steps) (240-257)
  ├─ this.verify()           // 241：coordDigest() 与 this._print 比较
  │     └─ 首次 _print===undefined → 记录摘要并再次 this.update()（清空空表、重建 dpoints）
  ├─ steps = steps || 100
  ├─ 缓存命中判定：this._lut.length === steps + 1   // 第 243 行（唯一的“键”）
  │     命中 → 直接返回同一数组引用
  └─ 未命中 → this._lut = []; steps++; 循环 steps 次，t=i/(steps-1)，
             p=this.compute(t); p.t=t; push → 长度 = 原始 steps+1
```

失效路径有两条：

- **主动失效**：`update()`（`src/bezier.js:201-206`）无条件 `this._lut = []`，并重建 `this.dpoints`（`utils.derive`，`src/utils.js:233-251`）与 `this.clockwise`。`setRatios()` 也显式清空（`src/bezier.js:182`）。
- **惰性失效**：每次 `getLUT()` 先调 `verify()`（`src/bezier.js:185-191`），用 `coordDigest()`（`193-199`）对当前 `points` 做字符串摘要；摘要变化才把新摘要存入 `_print` 并调用 `update()`。

### 2.3 运行时验证（源码路径，模拟编辑器的精确序列）

脚本对 `new Bezier(100,25,10,90,110,100,150,195)` 先建默认 LUT，再执行与 `interaction.js` 相同的“原地改 `points[1]` (+40,-30) + `curve.update()`”：

| 检查项 | 结果 |
|---|---|
| 默认 `getLUT()` 长度 | 101（=100+1） |
| 未变几何重复 `getLUT()` 返回同一数组引用 | ✅ true（缓存复用） |
| `getLUT(16)` 长度 / 重复调用同引用 | 17 / ✅ true |
| 先 `getLUT(16)` 再回 `getLUT()` | 长度 101，重建新数组（单槽键按长度区分） |
| `lut[0] === curve.points[0]`、`lut[100] === curve.points[3]` | ✅ 均为 **true（端点别名）** |
| 拖动 p1 后 `compute(0.5)` | `(76.25,98.75)` → `(91.25,87.50)` |
| 拖动后 `getLUT()[50]` 是否等于新 `compute(0.5)` | ✅ 是；且不等于旧表值 |
| 拖动后 `project({x:100,y:100})` | 返回 `t≈0.5800, (98.65,100.70)`，随新几何 |
| 不调 `update()`、只原地改点后 `getLUT(16)` | `verify()` 检出摘要变化 → 重建（正常自愈） |

**即：标准编辑器路径下，“拖动后仍用旧采样表”不成立。** 问题集中在缓存契约的边界上，见下节。

---

## 3. 缓存键、重算边界与已证实的缺口

### 3.1 缓存键只有长度，没有几何版本

`src/bezier.js:243`：

```js
if (this._lut.length === steps + 1) {
  return this._lut;
}
```

这个键在“`_lut` 内容始终由当前 `points` 生成”的前提下是正确的（长度精确编码了生成时的 `steps`），但它**不包含任何几何标识**。因此缓存正确性完全取决于失效是否发生。一旦出现“几何变了但 `_lut` 既没被 `update()` 清空、`verify()` 又没检出变化”，长度匹配就会把**旧表当作命中返回**。

另外它是**单槽缓存**：交替调用 `getLUT(16)` 与 `getLUT()` 会每次互相驱逐、反复重建（实验中“back to default”即为新数组）。没有多步数并存的键空间。

### 3.2 缺口 A：`coordDigest()` 无分隔符拼接，存在摘要碰撞（实测陈旧）

`src/bezier.js:193-199`：

```js
coordDigest() {
  return this.points
    .map(function (c, pos) {
      return "" + pos + c.x + c.y + (c.z ? c.z : 0);
    })
    .join("");
}
```

每个点的摘要段是 `位置下标 + x 的十进制串 + y 的十进制串 + z 兜底 0`，段内/段间都没有分隔符，数字的字符串拼接存在文法歧义。实测一对不同坐标产生**完全相同的摘要**：

- 点 `pos=1`：`(x=1, y=23)` → 段 `"1" + "1" + "23" + "0" = "11230"`
- 改为 `(x=12, y=3)` → 段 `"1" + "12" + "3" + "0" = "11230"`

用真实实例复现（`/tmp/lut-audit.mjs`）：

```js
const b3 = new Bezier(0, 0, 1, 23, 2, 3, 3, 4);   // p1=(1,23)
const l3old = b3.getLUT(16);                        // 17 点，_print=旧摘要
b3.points[1].x = 12; b3.points[1].y = 3;            // 原地拖动，不调 update()
const l3new = b3.getLUT(16);                        // verify 认为摘要未变
// l3new === l3old  → 直接复用旧表（true）
// l3new[8].x = 1.5000（旧几何 t=0.5）
// b3.compute(0.5).x = 5.6250（新几何）
```

后果：`on()` 命中判定、`project()` 的粗搜最近邻下标都会基于旧采样；`project()` 的细搜窗口围绕**旧的 `mpos`** 展开（`src/bezier.js:279-297`，窗口仅 `(mpos±1)/l` 加约 21 个直接 `compute` 点），若旧最近邻区域与新曲线真实最近区域不重叠，投影结果也是错的。

> 对本仓库的文档编辑器：`interaction.js:59` 每帧显式 `update()` 把 `_lut` 置空，所以碰撞场景在该接线中被第一道防线挡住；该缺口影响的是**不调用 `update()`、依赖 `verify()` 自愈的第三方编辑器/批处理/撤销重做实现**——而 `verify()` 正是库为这种用法提供的机制。

### 3.3 缺口 B：摘要与失效都不覆盖 `ratios`

`compute()` 在 `this.ratios` 存在时走 `utils.computeWithRatios`（`src/bezier.js:313-318`、`src/utils.js:174-231`），几何结果依赖 `ratios` 数组。但：

- `coordDigest()` 不包含 `ratios`；
- 只有 `setRatios()`（`src/bezier.js:177-183`）会重新赋值并清空 `_lut`；
- 若调用方**原地修改** `curve.ratios[i] = ...`（数组引用不变），摘要不变、长度键命中 → 旧表被复用。实测：

```js
const b4 = new Bezier(0,0, 1,1, 2,2, 3,3);
b4.setRatios([1,1,1,1]);
const l4old = b4.getLUT(16);
b4.ratios[0] = 5;                 // 原地改 ratio
const l4new = b4.getLUT(16);      // l4new === l4old → true（陈旧）
```

### 3.4 缺口 C：LUT 端点与控制柄对象别名，外部持有表会“半新半旧”

`utils.compute` 对端点有短路（`src/utils.js:92-102`）：

```js
if (t === 0) { points[0].t = 0; return points[0]; }   // 返回活动控制柄对象
if (t === 1) { points[order].t = 1; return points[order]; }
```

因此 LUT 的首尾元素就是 `curve.points[0]` / `curve.points[order]` 本体（实验中别名断言为 true）。这带来两个生命周期问题：

1. 库内 `update()` 是**整体替换** `_lut` 数组，所以库自身不会带着旧表继续用；但**任何把 LUT 或其元素保存下来的调用方**（例如编辑器缓存 `const samples = curve.getLUT()` 供碰撞/绘制复用）在拖动后会看到：首尾点随控制柄原地变化（因为是同一对象），而中间采样仍是旧坐标——一张被撕裂的混合表。
2. `getLUT`/`project` 会在这些共享对象上写 `.t`（以及 `project` 写 `.d`，`src/bezier.js:300-301`），给控制柄对象附加查询状态；若同一控制点被多条曲线/多个 LUT 共享（闭合拼接场景常见），会产生跨实例的属性干扰。

### 3.5 缺陷 D：`Bezier.on()` 碰撞查询在有命中时必抛 `ReferenceError`

`src/bezier.js:259-272`：

```js
on(point, error) {
  error = error || 5;
  const lut = this.getLUT(),
    hits = [];
  for (let i = 0, c, t = 0; i < lut.length; i++) {   // t 用 let 声明在 for 头
    c = lut[i];
    if (utils.dist(c, point) < error) {
      hits.push(c);
      t += i / lut.length;
    }
  }
  if (!hits.length) return false;
  return (t /= hits.length);                        // 第 271 行：t 已出 for 作用域
}
```

`for (let i = 0, c, t = 0; ...)` 中的 `t` 是 for 语句词法作用域内的绑定，循环外不可见。有命中时第 271 行读取未声明的 `t` → `ReferenceError: t is not defined`（ESM 严格模式）。实测三个运行时全部复现：

- `src/bezier.js`（Node 24 ESM）：`on(中点, 1)` → `ReferenceError: t is not defined`；`on(远离点, 1)` 无命中 → 正常返回 `false`。
- `docs/js/bezier.js` 副本：同样抛错（代码同构）。
- `dist/bezier.cjs`（npm `main` 入口）：esbuild 把循环内 `t` 改名为 `t2`，但 `return t /= hits.length` 仍引用裸 `t` → CJS 严格模式下同样 `ReferenceError`。

也就是说，题目所说的“碰撞查询”里最直接的 LUT 命中 API `on()` 当前是坏的（且无测试覆盖；`test/functionality/` 下没有 `on.test.js`）。即便修复作用域，其累加语义也值得一并修正：它累加的是 `i/lut.length`（而非采样参数 `t = i/(lut.length-1)`，LUT 元素本身已带 `.t`），再除以命中数，得到的是近似的平均下标比例。

### 3.6 附带发现：`update()` 不刷新构造期缓存的 `_linear`

`_linear` 在构造函数中一次性计算（`src/bezier.js:86-88`，由 `utils.align` 判定是否近似直线），而 `update()`（`201-206`）只刷新 `_lut/dpoints/clockwise`，不重算 `_linear`。它被 `offset(d)`（`535`）、`scale(d)`（`662`）、`outline()`（`726`）用作分支条件。实测：

- 共线三次曲线（`_linear=true`）把中间柄拖离直线并 `update()` 后，`_linear` 仍为 `true` → `offset(25)` 走直线偏移分支；
- 弯曲曲线把两个内部控制柄拖到与端点共线后，`_linear` 仍为 `false` → 继续走 `reduce()` 分支。

文档页的 `offset`/`outline`/`scale`/`reduce` 示例恰好在每次拖动重绘时调用这些方法，因此拖动跨越“直/曲”阈值时可能出现与当前几何不符的分支输出（这不是 LUT 陈旧，但属于同一类“几何变化后派生缓存边界未闭合”问题）。

### 3.7 文档站副本的缓存键分叉

`docs/js/bezier.js:1205-1222`（页面 `index.html:9` 与 `loader.js:60` 实际 import 的文件）：

```js
getLUT(steps) {
  this.verify();
  steps = steps || 100;
  if (this._lut.length === steps) {   // ← 应为 steps + 1（生成后表长是 steps+1）
    return this._lut;
  }
  this._lut = [];
  steps++;                            // 之后 push steps 个点 => 长度 = 原 steps+1
  ...
}
```

实验对照：

| 检查 | `src/`（键 `=== steps+1`） | `docs/js/bezier.js`（键 `=== steps`） |
|---|---|---|
| 重复 `getLUT()` 同引用 | true（命中） | **false（每次重建）** |
| 重复 `getLUT(16)` 同引用 | true | **false** |
| 拖动后表是否新鲜、与 compute 一致 | 是 | 是（因为每次都重建） |
| 摘要碰撞时是否返回旧表 | 是（陈旧） | 否（键失配强制重建） |
| 原地改 ratios 后是否复用旧表 | 是（陈旧） | 否 |

即：文档副本的 off-by-one 是**性能缺陷**（页面上每次鼠标移动/悬停都对每个示例重建 17 或 101 个采样点；`#project` 图每次悬停都重建默认 101 点表），不是陈旧缺陷；但它与包源码/构建产物不一致，说明 `docs/js/bezier.js` 是未随 6.1.4 源码同步的旧打包件，分析和修复都不能只看 `src/`。

---

## 4. 哪些查询复用缓存，哪些变化必须重新生成

### 4.1 查询与 `_lut` 的关系（全量清点 `src/bezier.js`）

| API | 是否读 `_lut` | 几何数据来源 | 拖动后（经 `update()`）表现 |
|---|---|---|---|
| `getLUT(steps)` | 本身 | `compute` 逐点生成 | `update` 已清空 → 重建；未 update 时由 `verify` 摘要决定 |
| `on(point, error)` | **是**（`261`） | LUT 线性扫描 | 表新鲜则判定新鲜；但有命中时当前直接抛错（3.5） |
| `project(point)` | **是**（`276`，粗搜 `closest`） | LUT 选最近邻下标 + `compute` 细搜（`290-299`） | 粗搜依赖表新鲜度；细搜直接算当前几何 |
| `get(t)` / `compute(t)` | 否 | `this.points`（或 ratios）实时计算 | 永远反映当前点（端点除外，返回活动对象） |
| `derivative/dderivative(t)` | 否 | `this.dpoints`（`update` 重建） | 标准拖动路径下新鲜；未调 `update` 时为旧导数 |
| `normal/curvature` | 否 | `dpoints[0/1]` | 同上 |
| `extrema()/bbox()/overlaps()` | 否 | `utils.droots` 对 `dpoints` 求根 + `get` 取值（`503-512`、`utils.js:488-511`） | 依赖 `dpoints` 新鲜；`bbox` **没有**缓存（文档第 521 行“if not cached”的措辞已过时） |
| `length()` | 否 | 24 点 Gauss-Legendre 对 `derivative` 积分（`214-216`、`utils.js:265-276`） | 依赖 `dpoints` 新鲜 |
| `inflections()` | 否 | `utils.inflections(this.points)` 直接用点 | 总是当前 |
| `hull(t)` | 否 | 对 `points` 实时 de Casteljau | 总是当前 |
| `split / reduce / selfintersects / intersects` | 否 | 实时分裂/求根/迭代；**产出全新 `Bezier` 实例** | 原曲线缓存不受影响；新实例各自建表 |
| `offset / scale / outline / outlineshapes` | 否（内部 `reduce()`/`length()`/`normal`） | 实时派生并返回新 `Bezier`/`PolyBezier` | 每帧重新生成即新鲜；`_linear` 分支可能陈旧（3.6） |
| `arcs()` | 否 | 大量 `this.get(t)` 实时计算 + 圆心迭代 | 总是当前 |
| `toSVG/toString` | 否 | `points` 直读 | 总是当前 |
| `PolyBezier.length/bbox/offset`（`poly-bezier.js:38-67`） | 无自己的缓存 | 逐分段委托 | 每次聚合重算；新鲜度等于各分段实例的新鲜度 |

结论：**只有 `on()` 与 `project()` 两个查询复用采样表**；`getLUT()` 自身是缓存的生产者。绘制侧，`CodeExample.drawCurve/drawSkeleton/drawbbox/drawHull/drawShape` 全部直接读 `curve.points` 或当帧派生对象，只有 `getLUT` 示例的圆点和 `project` 示例的标记使用采样表。

### 4.2 变化 → 失效/重算要求矩阵

| 变化 | 现有机制是否保证 `_lut` 重建 | 必须重新生成的东西 |
|---|---|---|
| 编辑器拖任意控制柄（`interaction.js`：原地改点 + `curve.update()`） | ✅ 保证（`update` 清空） | LUT、`dpoints`、`clockwise` 全部重建；`_linear` 不重建（缺口） |
| 应用直接改 `points[i].x/y/z` 后显式 `curve.update()` | ✅ 保证 | 同上 |
| 直接改点、**不**调 `update`，随后调 `getLUT/on/project` | ⚠️ 通常由 `verify` 摘要检出并 `update`；**摘要碰撞时漏检**（3.2） | LUT（应重建）、`dpoints`（在 `verify→update` 时重建；若摘要碰撞则连导数也是旧的） |
| `setRatios(newRatios)` | ✅ 显式清空（`bezier.js:182`） | LUT；`compute` 立即用新 ratios |
| 原地改 `curve.ratios[i]` | ❌ 不清、摘要不含 ratios → 旧 LUT 复用（3.3） | LUT 必须重建 |
| 以不同 `steps` 调 `getLUT` | ✅ 长度键不匹配 → 重建（单槽，旧表被替换） | 新步数的表；切回原步数会再次重建 |
| 几何未变重复查询同 `steps` | ✅ 复用同一数组引用（期望行为，也是缓存的全部收益） | 无 |
| 几何未变但调用方持有旧 LUT 数组 | 库内替换不影响外部引用；端点还是共享对象（3.4） | 调用方需自行丢弃旧表；不能假设库会通知 |
| `split/reduce/outline/...` 产生的派生曲线被跨帧缓存 | 派生实例有自己的 `_lut`，不会随原曲线 `update` 失效 | 编辑器每帧重算（文档做法）才安全；若应用缓存派生结果，需在拖动后整体重建 |
| 多段 `PolyBezier` 中拖动某一段的控制点 | 仅该段实例被 `update`；`PolyBezier` 无缓存 | 被拖段的 LUT/导数；**共享节点对应的兄弟段**需另行失效（见第 5 节） |
| 外部增删 `curve.points` 元素或改 `order/_3d/dims` | ⚠️ 摘要长度变化通常触发 `update`，但 `this.order/this.dims/_linear` 是构造期字段，`update` 不更新 | 这些结构性字段无正规变更 API，应直接 `new Bezier(newPoints)` |
| 闭合曲线首尾坐标被拖成重合/分离 | 单条实例路径同上；若靠两段拼接则按多段处理 | 同多段场景；闭合拓扑本身没有版本号 |

---

## 5. 闭合曲线的影响

库的参数域始终是开放区间 `t∈[0,1]`（`Bezier` 表示从 `points[0]` 到 `points[order]` 的单段），代码中没有任何 `closed/isClosed/closeCurve` 概念（全仓搜索仅命中 Canvas 的 `closePath()`）。实际“闭合”有两种构造方式，缓存影响不同：

### 5.1 首尾坐标重合的单条 Bezier（伪闭合环）

例如实验中的 `new Bezier([{x:50,y:0},{x:100,y:50},{x:0,y:50},{x:50,y:0}])`：

- LUT 仍覆盖 `t=0..1`，首点与末点坐标相同但来自两个不同的控制柄对象（`points[0]` 与 `points[3]`），且分别与 `lut[0]`、`lut[100]` 别名。
- 拖动起点柄并 `update()` 后表正确重建（实验：新 `lut[0]=(30,10)`，`lut[100]` 仍是终点柄 `(50,0)`）——环被打开，这正是期望的几何语义：**库不会自动维持“首尾必须重合”的闭合约束**；若编辑器要求闭合，需要在拖动其中一个端点时把坐标同步给另一个，并对同一实例调一次 `update()`（一次即可，`_lut` 已清）。
- 命中测试问题：`interaction.js:26-33` 对所有点做 10px 命中，重合端点 `(50,0)` 处两个柄都命中，**最后遍历到的 index=3（终点）获胜**（实验复现 winner=3），用户无法直接拖到“起点”柄；需要加大拾取优先级（如仅端点按距离排序取最近、或去重）。
- `project/on` 在闭合环上没有“跨越 t=1/0 接缝”的最近点概念：`project` 的粗搜下标窗口与细搜都被钳制在 `[0,1]`（`src/bezier.js:298`），跨接缝的最近点可能被算成端点；LUT 在接缝处有两个重合但不连续采样的端点。

### 5.2 `PolyBezier` 多段拼接（真正的闭合轮廓，如 `outline()` 产物）

`outline()` 返回 `new PolyBezier(segments)`（`src/bezier.js:815`），段序列由直线端盖 + 正向偏移曲线 + 反向偏移曲线组成，首尾通过 `utils.makeline` 端盖相接。`PolyBezier`（`src/poly-bezier.js`）：

- **不持有 LUT 或任何几何缓存**；`length()` 逐段 `length()`（`38-46`）、`bbox()` 逐段 `bbox()` 后 `expandbox`（`52-59`）、`offset()` 逐段 `offset()` 再包成新 `PolyBezier`（`61-67`）。所以对 `PolyBezier` 本身不存在“旧采样表”。
- 但它的每个 `curves[i]` 是独立 `Bezier`，各自有 `_lut/_print/dpoints/_linear`。在文档编辑器里，每个 figure 只把**一个** `curve` 交给 `handleInteraction`，而 `outline` 示例的 `curve` 是原始单段、轮廓是 draw 内每帧重新 `curve.outline(25)` 生成的临时 `PolyBezier`——拖动时原 curve 被 `update`，下一帧全部派生段全新构造，**没有跨帧缓存问题**。
- 若某个应用做“闭合曲线编辑器”，把 `PolyBezier` 的各段交给同一个拖动控制器（或多个 `handleInteraction`），则必须处理**共享节点的失效广播**：实验中把两段菱形拼接的 `segA` 终点拖到 `(120,20)` 并 `segA.update()` 后，`segA` 的 LUT 重建、`poly.bbox()` 立即按新段重算（x max 100→120），但 `segB` 的起点仍在 `(100,0)`、其 LUT 继续命中自身旧表（对 segB 自身几何而言仍有效），组装出的闭合环在接缝处出现缺口。若共享节点使用**同一对象引用**（`segB.points[0] = segA.points[3]`），原地改坐标会同时改变两个段的点数据，但只有 `segA.update()` 清了 `segA._lut/dpoints`；`segB` 要等到其 `getLUT()` 的 `verify()` 摘要变化才自愈 LUT，而 `segB.derivative/normal/...` 在下次 `update`/`verify` 前仍用旧 `dpoints`。稳妥做法是：节点变更后对**所有引用该节点的段**统一调用 `update()`，或维护一个带版本号的组合根并让各段缓存键纳入共享版本。

---

## 6. 高阶曲线（order ≥ 4）的影响

构造器对 `coordlen > 4`（即 5 个及以上点）或单数组参数且数值个数不属于 6/8/9/12 时标记 `higher = true`，只接受 `new Bezier(point[])`（`src/bezier.js:42-62`）；`this.order = points.length - 1`（`79`），LUT/查询循环全部基于 `this.points` 与 `this.order`，没有阶数分支。

实测 5 点二阶？不，是 **order=4** 的曲线 `[{0,0},{0,1},{1,1},{1,2},{2,2}]`：

- `getLUT(100)` 得 101 点，`LUT[50]=(0.75,1.25)` 与 `compute(0.5)` 一致；
- 拖动中间柄 `points[2].x=0.5` + `update()` 后，表换成新数组、`LUT[50]=(0.563,1.25)` 与新 `compute` 一致；
- 再次 `getLUT(100)` 返回同一引用（缓存命中）。

因此**缓存生命周期、键、失效边界与低阶完全相同**，题目担心的“高阶曲线缓存不失效”在 LUT 层没有特殊缺陷。需要注意的高阶相关差异：

1. **生成成本更高**：`utils.compute` 对 `order >= 4` 走 de Casteljau，且每个采样点先 `JSON.parse(JSON.stringify(points))` 深拷贝全部控制点（`src/utils.js:157`），再做 O(order²) 迭代。100 步 LUT 对 5–8 阶曲线在拖动每帧重建仍可接受，但配合文档副本“每次调用都 miss”的键 bug（3.7）或多个不同 `steps` 交替，拖动帧开销会放大。
2. **端点别名同样存在**（t=0/1 短路在阶数分支之前，`utils.js:92-102`）。
3. **文档演示渲染器不支持高阶**：`CodeExample.drawCurve` 只处理 `p.length===3`（二次）和 `===4`（三次），否则只 `moveTo(p[0])` 后 `stroke()`，没有任何曲线段（`code-example.js:85-103`）；`drawSkeleton` 也只画 `[0]-[1]` 与 `[2]-[3]`（`code-example.js:66-78`），高阶中间柄没有骨架线。`interaction.js` 的命中遍历本身支持任意点数，所以高阶柄可拖，但页面上看不到完整曲线——这是演示层限制，与缓存无关。
4. **`split()` 对高阶不正确**：非二次分支硬编码三次 de Casteljau 下标 `[q[0],q[4],q[7],q[9]]`（`src/bezier.js:447-454`），而 `hull()` 对高阶会生成更长的 `q`。这会影响 `reduce()/offset()/outline()/intersects()/selfintersects()` 在高阶曲线上的结果；但这些 API 每次产生新实例/实时计算，不经过 `_lut` 复用，不属于本次缓存失效问题，仅在此提示高阶曲线在该库中的整体成熟度。
5. 高阶 3D（6 点以上带 z）同理：`coordDigest` 含 `c.z`，`derive`/`compute` 都处理 z，缓存行为一致。

---

## 7. 问题分级与修复建议（供后续修改参考）

本次任务按要求只产出本分析文件，未改动库代码。建议的修复优先级：

| 优先级 | 问题 | 建议 |
|---|---|---|
| P0 | `Bezier.on()` 循环外引用 `let t`，有命中必崩（`src/bezier.js:263,271`；docs 副本与 dist 同样） | 把累加器声明移到循环外（`var t = 0` 或在方法体用 `let t=0`，循环头只留 `i,c`），并改为对命中采样的 `p.t` 求平均；补 `on()` 单测（命中/未命中/拖动后） |
| P1 | 缓存键不含几何版本，摘要碰撞/`ratios` 原地变更可致旧表复用 | 引入显式修订号：`constructor` 与 `update()` 中 `this._rev = (this._rev||0)+1`；`getLUT` 记录 `this._lutSteps`、`this._lutRev`，命中条件改为 `this._lut && this._lutSteps===steps && this._lutRev===this._rev`（或保持“update 清表”为主、键加 rev 双保险）。`coordDigest` 改带分隔符并纳入 `ratios/_3d/order`，例如 `points.map((c,i)=>[i,c.x,c.y,c.z??0].join(",")).join("|") + "#" + (this.ratios?this.ratios.join(","):"")` |
| P1 | `docs/js/bezier.js` 键 off-by-one 且与源码分叉 | 用当前 `npm run build` 产物（或直接让文档模块引用 `../src/bezier.js`）替换 `docs/js/bezier.js`，消除两份实现；修复后文档拖动才能真正享受缓存，同时必须确认 P1 的失效加固已合入 |
| P2 | `update()` 不重算 `_linear` | 把构造期 `align`/基线距离判定抽成 `computeLinear()`，在 `update()` 末尾调用；或让 `offset/scale/outline` 每次按需重算线性判定 |
| P2 | LUT 端点别名活动控制柄、在柄对象上写 `.t/.d` | `utils.compute` 的 t=0/1 短路返回坐标副本（或 LUT 构建时对首尾做拷贝）；`project` 的结果对象与控制柄解耦 |
| P2 | 外部持有 LUT 无失效通知；闭合多段无广播 | 文档/README 明确“LUT 数组只在本次查询内有效，几何变更后必须重新 `getLUT`”；闭合编辑器用共享节点注册表，拖动后对所有关联段 `update()`；重合端点命中按距离择优 |
| P3 | 单槽 LUT 交替 steps 反复重建；文档悬停即全量重绘 | 可按 steps 维护 `Map<steps, lut>`（设上限）；交互层在悬停重绘中对无 evt 依赖的图减少调用，或 `requestAnimationFrame` 合并拖动帧 |

### 建议新增的回归测试（对应本次分析的复现）

1. `on()`：对已知曲线在 `t=0.5` 附近点调用，返回接近 0.5 的数值且不抛错；远离曲线返回 `false`。
2. 缓存失效：建 LUT → 原地改点 → **不调 update** 直接 `getLUT()`，断言表中点等于新 `compute`；再断言 `getLUT()` 重复调用同引用。
3. 摘要健壮性：构造 3.2 的碰撞坐标对，断言 `coordDigest()` 不同（或缓存修订号变化）。
4. ratios：`setRatios` 后原地改 `ratios[0]`，`getLUT` 结果反映新 ratios。
5. 编辑器级（可用 jsdom + canvas stub 或抽取交互逻辑）：模拟 mousedown/mousemove/mouseup，断言 `curve._lut` 在每帧后被重建且 `project` 跟随。
6. 闭合/高阶：PolyBezier 共享节点拖动后所有关联段的 LUT 修订号变化；order=4 曲线拖动后 LUT 与 `compute` 一致。

---

## 8. 附：本次核查涉及的关键文件

- `src/bezier.js` —— `Bezier` 类：构造（24-94）、`setRatios`（177-183）、`verify/coordDigest`（185-199）、`update`（201-206）、`getLUT`（240-257）、`on`（259-272）、`project`（274-303）、`compute`（313-318）。
- `src/utils.js` —— `compute`（90-172，端点别名 92-102、高阶 de Casteljau 156-171）、`computeWithRatios`（174-231）、`derive`（233-251）、`closest`（336-348）、`getminmax`（488-511）。
- `src/poly-bezier.js` —— 多段容器，无缓存（38-67）。
- `docs/js/interaction.js` —— 控制柄拖拽与 `curve.update()` 调用（10、22-61）。
- `docs/js/loader.js` —— 每个示例的模块包装与 `onupdate → reset + draw` 接线（20-29、57-65）。
- `docs/js/code-example.js` —— Canvas 绘制器；`drawCurve` 直读 points（80-104），`drawSkeleton` 仅支持 2/3 阶（66-78）。
- `docs/index.html` —— `#getLUT`（134-151）、`#project`（565-597）等全部可拖动示例。
- `docs/js/bezier.js` —— 文档站实际加载的旧打包副本；缓存键分叉在 1205-1222，`on` 在 1224-1237。
- `dist/bezier.js` / `dist/bezier.cjs` —— 当前源码的构建产物，键为 `steps+1`；CJS 版 `on()` 同样存在 `t` 作用域 bug。
- `test/functionality/getlut.test.js` —— 仅断言 `getLUT(100)` 产出 101 点；无 `on()`、无失效/拖动场景测试。
