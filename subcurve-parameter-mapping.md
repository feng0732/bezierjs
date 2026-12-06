# 子曲线参数映射分析：Bezier 分割如何传递原参数、控制点与端点切线

- 分析对象：`bezier-js@6.1.4`（见 `package.json`，ESM 入口 `src/bezier.js`）
- 阅读的实际代码：`src/bezier.js`（`Bezier.split / hull / reduce / intersects / length / normal / outline` 等）、`src/utils.js`（`map / derive / compute / pairiteration / roots / length`）、`src/poly-bezier.js`
- 副本对照：`dist/bezier.js`（esbuild 产物）与 `docs/js/bezier.js`（文档用副本）中的 `split` 逻辑与 `src/` 一致；`test/` 直接 import `src/`，故本文以 `src/` 行号为准
- 验证方式：Node `v24.14.1` 直接 import `src/` 运行独立复算脚本（61 条断言全部通过）；`NODE_OPTIONS=--experimental-vm-modules npx jest ./test/` 结果 **10 suites / 33 tests 全部通过**

本文回答路径编辑器的核心问题：把一条原曲线 `C` 按参数区间切成片段 `F` 后，片段自身的局部参数 `u∈[0,1]` 如何对应回原曲线参数空间 `s∈[0,1]`；嵌套分割与端点区间的可复算关系是什么；退化区间会让哪些后续几何查询出错或静默丢结果。

---

## 1. 结论速览

1. **分割本身是精确的 de Casteljau 限制（restriction）**：`Bezier.split(t1, t2)` 用 de Casteljau 三角表切出子曲线，二次/三次的新控制点就是三角表中的特定行（`src/bezier.js:445-456`），片段几何与原曲线在对应区间上**数学恒等**（实测误差 ≤ 1e-12，来自两条计算路径的浮点舍入，非位级相同）。
2. **原参数空间只通过两个普通属性 `_t1 / _t2` 传递**：每个 `Bezier` 构造时默认 `_t1=0, _t2=1`（`src/bezier.js:91-92`）；每次分割用 `utils.map` 把切割点映射到接收者的 `[_t1,_t2]`（`src/bezier.js:459-462`）。片段 `F` 的局部参数 `u` 到原参数 `s` 的桥是唯一的仿射映射：

   ```
   s = π_F(u) = F._t1 + (F._t2 - F._t1) * u        (u ∈ [0,1])
   u = (s - F._t1) / (F._t2 - F._t1)               (F._t2 > F._t1 时)
   ```

   该映射是**参数线性**的，不是弧长线性的（参数切在 `k`，参数宽度按 `k : 1-k` 分配，弧长并不按此比例）。
3. **端点切线方向被精确继承，切向量按区间参数长度缩放**：片段不保存切线字段，切线由新控制点经 `utils.derive`（`src/utils.js:233-251`）重新导出。链式法则给出恒等式：

   ```
   F'(u) = (F._t2 - F._t1) * C'( π_F(u) )
   ```

   即片段局部参数下的导数是原曲线导数乘以区间参数宽度 `Δ`；切线方向不变，控制柄长度按 `Δ` 缩放（实测见 §4）。
4. **嵌套分割可逐跳折叠复算**：对任意携带 `[_t1,_t2]=[A,B]` 的片段，在其局部参数 `k` 处切分，左子区间为 `[A, A+(B-A)k]`，右子区间为 `[A+(B-A)k, B]`。无论嵌套多少层、每次取左/取右，端点都可由这条递推式唯一重算（实测三层嵌套 `R@0.4 → L@0.25 → R@0.6` 得到原参数区间 `[0.49000000000000005, 0.55]`，与一次性 `C.split(0.49000000000000005, 0.55)` 几何完全一致）。
5. **长度查询不需要参数回映**：`F.length()` 用 24 点 Gauss-Legendre 积分片段自身导数（`src/utils.js:265-276`），而弧长在参数重参数化下不变，所以 `F.length()` 直接等于原曲线在 `[F._t1, F._t2]` 上的弧长（实测 `C.length() ≈ left.length()+right.length()`）。
6. **交点查询有两个必须知道的坑**：
   - 曲线-曲线求交的叶子返回的是**字符串 `"ta/tb"`**，其中 `ta/tb` 是叶子片段 `_t1/_t2` 中点按 `1e-5` 截断的近似值（`src/utils.js:802-810`），不是根解；而直线-曲线求交返回**数值 t 数组**（`src/bezier.js:850-859`）。
   - `reduce()`（求交/自交/轮廓的必经之路）第一遍会把分段的 `_t1/_t2` **覆写为接收者自身局部坐标系**的值（`src/bezier.js:593-594`）。因此对一个已映射回原空间的片段直接调 `F.intersects()`，得到的 t 是 **F 局部参数**，必须再用 §2 的仿射映射回原空间（实测 `FragA=C.split(0,0.5)` 求交得到 `"0.41062/..."`，回映 `0.5×0.41062=0.20531`，与在原曲线上直接求交的 `"0.20531/..."` 完全对上）。
7. **退化区间（零宽度 / 全控制点重合 / 浮点近退化）会让下游管线静默失效或抛错**：`normal()` 产生 `NaN`、`simple()` 恒为 `false`、`reduce()` 返回 `[]`，进而 `intersects()` 返回 `[]`（即使退化点正好落在另一曲线上也漏报）、`outline()` 抛 `TypeError`、`scale()` 产出 NaN 控制点；`length()/bbox()/project()/curvature()` 则安全（分别给出 0、零尺寸盒、点本身、`{k:0,r:0}`）。路径编辑器应在切分后加退化过滤与合并（§7 给出守卫代码）。
8. **能力边界**：`split` 的控制点下标硬编码为二次/三次三角表（`src/bezier.js:447-454`），对四阶及以上曲线会切出错误的三次片段（实测四阶曲线 `split(0.5)` 左端点为 `(1.75,0.75)`，而真实 `C(0.5)=(1,0.875)`）；`split` 走原始 `points`，不支持 `setRatios` 的加权求值。SVG 路径编辑器通常只处理 `Q/C` 片段，不受影响。

---

## 2. 两套参数空间与唯一的映射桥梁

### 2.1 构造时的默认坐标

`Bezier` 构造函数在建立控制点、阶数、`_linear` 判定之后初始化参数区间（`src/bezier.js:90-93`）：

```js
this._lut = [];
this._t1 = 0;
this._t2 = 1;
this.update();
```

`update()`（`src/bezier.js:201-206`）只重建 LUT 与导数控制点 `this.dpoints`，**不会修改 `_t1/_t2`**；`verify()/coordDigest()` 触发的 `update()` 同样如此。也就是说：

- 一个"新构造的原曲线"的 `_t1/_t2` 就是它自己的参数定义域 `[0,1]`；
- `_t1/_t2` 是**普通可枚举属性**，不属于构造参数，不进入 `toString()`/`toSVG()` 的序列化（`src/bezier.js:160-175` 只输出 `points`），也不会被 `raise() / align() / scale() / translate()` 等返回新 `Bezier` 的方法携带——这些方法 `new Bezier(...)` 后 `_t1/_t2` 重置为 `[0,1]`（实测三者均如此）。
- 因此对路径编辑器而言，`_t1/_t2` 是"这次分割快照"的来源标记，不是指向原曲线的活引用；序列化/撤销/重做时需要编辑器自行保存 `{ 原曲线 id, t0, t1 }`。若事后直接拖拽修改了片段控制点，`_t1/_t2` 不会自动失效，但此时它描述的几何对应关系已经是旧快照，编辑器应重新分割或重新映射。

### 2.2 `utils.map` 就是仿射重参数化

`src/utils.js:278-284`：

```js
map: function (v, ds, de, ts, te) {
  const d1 = de - ds,
    d2 = te - ts,
    v2 = v - ds,
    r = v2 / d1;
  return ts + d2 * r;
},
```

语义是把 `v` 从源区间 `[ds,de]` 线性映射到目标区间 `[ts,te]`。`split` 中四行元数据赋值的源区间恒为字面量 `[0,1]`（`src/bezier.js:459-462`），所以代入后就是：

```js
utils.map(v, 0, 1, A, B) = A + (B - A) * v
```

其中 `A=this._t1, B=this._t2` 是**接收者在原参数空间中的区间端点**。注意分母 `d1 = 1-0 = 1` 永远不为零；即使 `A===B`（退化片段），映射也安全地坍缩为常量 `A`（此时 `d2=0`，返回 `A + 0*v`）。

### 2.3 映射的几何恒等式（已逐点验证）

设原曲线为 `C`，片段 `F` 的元数据为 `[A,B]`，则对任意 `u∈[0,1]`：

```
F.get(u)  ≡  C.get( A + (B-A)·u )
F.derivative(u) = (B-A) · C.derivative( A + (B-A)·u )   （链式法则，见 §4）
```

实测曲线 `C = new Bezier(0,0, 0,1, 1,1, 1,0)`，取 `t=0.37` 分割的左右片段，在 `u=0, 0.13, 0.5, 0.91, 1` 各点与 `C.get(A+(B-A)u)` 比较，坐标差均 ≤ 1e-12。两参数切片 `C.split(0.2,0.7)` 同理在 `u=0,0.25,0.5,1` 全部吻合。

> 数值细节：`F.get(0)` 走 `utils.compute` 的 `t===0` 捷径，直接返回片段自己的 `points[0]` 对象（并在其上盖 `t=0`，`src/utils.js:92-95`）；该控制点是两轮 de Casteljau 算术的产物，与直接 `C.get(0.2)` 的计算路径不同，所以严格 `===` 比较为 `false`，容差比较一致。

---

## 3. 分割如何产生新控制点：de Casteljau 三角表

### 3.1 `hull(t)` 的下标表

`Bezier.hull(t)`（`src/bezier.js:411-433`）从原始控制点出发，逐层 `utils.lerp(t, ...)`，把整个 de Casteljau 三角按追加顺序放入 `q`。

**三次曲线（order=3）**，原始控制点 `P0,P1,P2,P3`，`q` 共 10 个元素：

| 下标 | 点 | 含义 |
|---|---|---|
| `q[0]` | `P0` | 起点 |
| `q[1]` | `P1` | 原控制柄 1 |
| `q[2]` | `P2` | 原控制柄 2 |
| `q[3]` | `P3` | 终点 |
| `q[4]` | `lerp(t,P0,P1)` = `P01` | 第一层 |
| `q[5]` | `lerp(t,P1,P2)` = `P12` | 第一层 |
| `q[6]` | `lerp(t,P2,P3)` = `P23` | 第一层 |
| `q[7]` | `lerp(t,P01,P12)` = `P012` | 第二层 |
| `q[8]` | `lerp(t,P12,P23)` = `P123` | 第二层 |
| `q[9]` | `lerp(t,P012,P123)` = `B(t)` | 切割点 |

**二次曲线（order=2）**，`P0,P1,P2`，`q` 共 6 个元素：

| 下标 | 点 | 含义 |
|---|---|---|
| `q[0..2]` | `P0,P1,P2` | 原始控制点 |
| `q[3]` | `P01` | 第一层 |
| `q[4]` | `P12` | 第一层 |
| `q[5]` | `P012 = B(t)` | 切割点 |

### 3.2 左右片段的控制点组装

`src/bezier.js:446-456`：

```js
const result = {
  left:
    this.order === 2
      ? new Bezier([q[0], q[3], q[5]])          // 二次左：[P0, P01, B(t)]
      : new Bezier([q[0], q[4], q[7], q[9]]),   // 三次左：[P0, P01, P012, B(t)]
  right:
    this.order === 2
      ? new Bezier([q[5], q[4], q[2]])          // 二次右：[B(t), P12, P2]
      : new Bezier([q[9], q[8], q[6], q[3]]),  // 三次右：[B(t), P123, P23, P3]
  span: q,
};
```

这正是 de Casteljau 分割的标准结论：

- 左片段是原曲线在参数区间 `[0, t]` 上的精确限制，其终点就是切割点 `q[9]/q[5]`；
- 右片段是 `[t, 1]` 上的精确限制，其起点是同一个切割点；
- 两侧在切割处共享几何点（由同一次三角计算产出，坐标值相同；元数据上 `left._t2 === right._t1` 为**位级相等**，因为两行 `utils.map(t1,0,1,A,B)` 是同参同表达式，实测 `true`）。

注意构造器对"点对象数组"入参会把每个点的 `x/y(/z)` 抽出来**重建为新的 point 对象**（`src/bezier.js:29-40, 68-78`），所以片段控制点是 `q` 中坐标的值拷贝而非引用（实测 `s.left.points[0] !== q[0]`，但坐标 `≈` 相等）。构造完成后 `update()` 调 `utils.derive` 重新生成片段自己的导数控制点（`src/utils.js:233-251`），因此**切线信息是从新控制点派生的，库中不存在需要单独传递的"端点切线字段"**。

### 3.3 `_t1/_t2` 的四行绑定

紧接组装之后（`src/bezier.js:459-462`），令接收者元数据为 `[A,B]`、切割参数为 `k=t1`：

```js
result.left._t1  = utils.map(0,  0, 1, this._t1, this._t2); // = A
result.left._t2  = utils.map(k,  0, 1, this._t1, this._t2); // = A+(B-A)k = M(k)
result.right._t1 = utils.map(k,  0, 1, this._t1, this._t2); // = M(k)
result.right._t2 = utils.map(1,  0, 1, this._t1, this._t2); // = B
```

于是：

| 片段 | 几何覆盖（接收者局部参数） | 元数据 `_t1,_t2`（原空间） |
|---|---|---|
| `left` | `u∈[0,k]` | `[A, M(k)]` |
| `right` | `u∈[k,1]` | `[M(k), B]` |

### 3.4 两参数形式 `split(t1, t2)`：切两次并回映第二刀

`src/bezier.js:435-472` 的完整控制流：

1. **端点捷径**（见 §5）：`t1===0 && t2` 真值 → `this.split(t2).left`；`t2===1` → `this.split(t1).right`。
2. 否则在 `t1` 处做一次完整 de Casteljau，得到 `{left, right, span}` 并绑定元数据。
3. `if (!t2) return result;`（`src/bezier.js:465-467`）：只给一个参数（或 `t2` 为 `0/NaN` 等假值）时返回**结果对象**。
4. 否则把第二刀从接收者区间 `[t1,1]` 换算到右片段的局部 `[0,1]`（`src/bezier.js:470`）：

   ```js
   t2 = utils.map(t2, t1, 1, 0, 1);   // k = (t2 - t1) / (1 - t1)
   return result.right.split(t2).left;
   ```

   对内层 `split(k)` 的左子再做一次 §3.3 映射，返回切片的元数据为：

   ```
   _t1 = M(t1) = A + (B-A)·t1
   _t2 = M(t1) + (B - M(t1))·k
       = A + (B-A)·t1 + (B-A)(1-t1)·(t2-t1)/(1-t1)
       = A + (B-A)·t2 = M(t2)
   ```

   即 `C.split(t1,t2)` 返回的 `Bezier` 恰好携带原空间区间 `[M(t1), M(t2)]`，几何是 `[t1,t2]` 的精确限制。实测 `C.split(0.2,0.7)` 的 `_t=[0.2,0.7]`；在已映射片段 `S1`（`_t=[0.4,1]`）上 `S1.split(0.1,0.9)` 得到 `_t=[0.46,0.94]`，与公式一致。

---

## 4. 端点切线与控制柄的传递（含实测）

### 4.1 导数控制点的尺度

`utils.derive`（`src/utils.js:233-251`）对阶数为 `n` 的曲线生成导数控制点，第一层为 `n·(P[i+1]-P[i])`。三次曲线 `C=(P0,P1,P2,P3)` 的一阶导数控制点即：

```
dpoints[0] = [3(P1-P0), 3(P2-P1), 3(P3-P2)]
```

`Bezier.derivative(t)` 就是在这组点上做 `utils.compute(t, ...)`（`src/bezier.js:336-338`）。

对在 `k` 处分割出的左片段 `L=[P0, P01, P012, B(k)]`：

```
L'(0) = 3(q4 - q0) = 3·k·(P1-P0) = k·C'(0)
L'(1) = 3(q9 - q7) = k·C'(k)
```

对右片段 `R=[B(k), P123, P23, P3]`：

```
R'(0) = 3(q8 - q9) = (1-k)·C'(k)
R'(1) = 3(q3 - q6) = (1-k)·C'(1)
```

二次曲线同构（系数为 2）：左片段 `L'(0)=k·Q'(0)`、`L'(1)=k·Q'(k)`；右片段 `R'(0)=(1-k)·Q'(k)`、`R'(1)=(1-k)·Q'(1)`。

一般化就是 §2.3 的链式法则：**片段局部参数导数 = 区间参数宽度 Δ × 原曲线在对应原参数处的导数**。

### 4.2 实测数值

三次曲线 `C = new Bezier(0,0, 0,1, 1,1, 1,0)`，`k=0.37`：

| 检查 | 实测 | 期望 | 结果 |
|---|---|---|---|
| `L.derivative(0)` | `(0, 1.11)` | `0.37·C'(0)=0.37·(0,3)=(0,1.11)` | ✅ |
| `L.derivative(1)` | 与 `0.37·C'(0.37)` 各分量差 ≤ 1e-10 | 同 | ✅ |
| `R.derivative(0)` | 与 `0.63·C'(0.37)` 一致 | 同 | ✅ |
| `R.derivative(1)` | `(0,-1.89)` | `0.63·C'(1)=0.63·(0,-3)=(0,-1.89)` | ✅ |
| 四条端点切线方向角 `atan2` | 与原曲线对应点方向差 ≤ 1e-12 | 方向不变 | ✅ |

二次曲线 `Q = new Bezier(0,0, 1,1, 2,0)`，`k=0.4`：`Q'(0)=(2,2)`，左片段 `L.derivative(0)=(0.8,0.8)=0.4·(2,2)`；`Q'(0.4)=(2,0.4)`，`L.derivative(1)=(0.8,0.16)=0.4·(2,0.4)` ✅。3D 三次曲线 `Z.split(0.25,0.75)` 的中点 `(0.5,0.75,1.5)` 与 `Z.get(0.5)` 完全一致，z 维映射同样成立。

### 4.3 对编辑器的含义

- **渲染/拖拽**：片段自带的控制点已经是正确的几何控制柄，端点切线方向与原曲线在切点处连续（C¹ 连续性在分割点两侧保持），直接用片段 `toSVG()` 即可画出与原曲线重合的局部路径。
- **若编辑器需要"原参数导数单位"下的切向量**（例如做切线手柄长度的原空间标定、或把片段结果回写为原曲线的参数化数据）：用 `C.derivative(s)` 或对片段导数除以 `Δ`：`C'(π(u)) = F'(u)/Δ`。
- **切线手柄的物理长度随片段参数宽度缩放**是正常现象：片段的 `u` 定义域被压缩到 `Δ` 长度，同样的几何切线在片段局部参数下的导数模长乘以 `Δ`。不要把片段导数的模长直接当作原参数速度。

---

## 5. 端点区间与边界行为（可复算清单）

以下每条均在 Node 中对 `C = new Bezier(0,0, 0,1, 1,1, 1,0)` 实际运行确认。

### 5.1 返回值形状不一致（编辑器最容易踩的 API 事实）

| 调用 | 返回 | 说明 |
|---|---|---|
| `C.split(k)`（只传一个参数） | **结果对象** `{ left: Bezier, right: Bezier, span: q }` | `t2` 为 `undefined`，两个捷径都不触发，走到 `if (!t2) return result` |
| `C.split(a,b)`（两参数，常规） | **Bezier**（区间 `[a,b]` 的切片） | 经 `result.right.split(k).left` 返回 |
| `C.split(0, t2)`，`t2` 真值 | **Bezier** = `C.split(t2).left` | 捷径 1，`src/bezier.js:437-439` |
| `C.split(t1, 1)` | **Bezier** = `C.split(t1).right` | 捷径 2，`src/bezier.js:440-442` |
| `C.split(0, 0)` / `C.split(a, 0)` | **结果对象**（不是 Bezier） | 第二参 `0` 是假值，`if (!t2)` 提前返回；请求的"第二刀=0"被忽略 |
| `C.split(1, 1)` | **Bezier**（退化点） | `t2===1` 捷径命中，返回 `C.split(1).right` |

复算示例：`C.split(0,0)` 返回 `{left,right,span}`，其 `.left` 是全 `(0,0)` 重合的点曲线且 `_t1=_t2=0`；`C.split(0.3,0)` 同样返回结果对象，`.left` 是 `[0,0.3]` 正常片段。编辑器若统一写 `const F = curve.split(a,b)` 后直接当 `Bezier` 用，必须保证 `b` 不是 `0`（或自行处理结果对象）。

### 5.2 端点切出的退化子片段

- `C.split(0).left`：三角表在 `k=0` 时所有 lerp 取首点，四个控制点全为 `P0=(0,0)`，元数据 `_t1=_t2=0` —— **零长度参数区间 + 点曲线**。`.right` 控制点为 `[q9,q8,q6,q3]=[P0,P1,P2,P3]`，几何与原曲线相同。
- `C.split(1).right`：四个控制点全为 `P3=(1,0)`，`_t1=_t2=1`；`.left` 即原曲线。
- `C.split(1,1)` → 上述 `t=1` 点；`C.split(0,0).left` → 上述 `t=0` 点。

### 5.3 捷径用严格相等，不做容差也不校验范围

- 捷径判断是 `t1 === 0`、`t2 === 1`（`src/bezier.js:437,440`）。`-0 === 0` 为 `true`；`1e-16` 这类近端点值不会走捷径，进入完整 de Casteljau（数学上正确，浮点上可能产生近退化片段，见 §7）。
- 库**不校验** `0≤t1≤t2≤1`。实测：
  - `C.split(0.7, 0.2)`（逆序）：仍返回 Bezier，元数据 `[_t1,_t2]=[0.7,0.2]`（`B<A`，方向反转），且 `F.get(0.5)` 恰好等于 `C.get(0.45)`（仿射映射 `0.7+(0.2-0.7)·0.5=0.45`）——逆序切片在数学上是沿原参数反向的精确限制，映射关系依然自洽；
  - `C.split(-0.2, 0.3)` / `C.split(0.2, 1.2)`：返回元数据超出 `[0,1]` 的外推切片，几何仍是多项式在该区间的精确限制（Bezier 多项式可外推），但下游 `extrema()` 等用 `t>=0 && t<=1` 过滤，行为会不同；
  - `C.split(1, 0.5)`：第二刀重映射 `map(0.5, 1, 1, 0, 1)` 分母 `1-t1=0`，得到 `-Infinity`，内层映射目标区间 `[_t1,_t2]=[1,1]` 的 `d2=0` 再产生 `1 + 0·(-Infinity)=NaN`，最终片段元数据 `_t2=NaN`、控制点含 NaN、`get()` 全 NaN。编辑器应在切分前把切割值约束到 `[0,1]` 并保证有序（或对 `t1===1 && t2<1` 等情形显式处理）。

### 5.4 端点区间的邻接关系

一次 `split(k)` 产生的两片在元数据上严格邻接：`left._t2 === right._t1 === M(k)`（同值浮点）。多刀切分若按"相邻区间"方式组织（如编辑器的切割点数组 `cuts=[c0=0,c1,...,cn=1]`，逐段 `C.split(c_i, c_{i+1})`），则每段 `F_i` 满足：

```
F_i._t1 = c_i,  F_i._t2 = c_{i+1}      （对根曲线直接切时）
F_i._t2 === F_{i+1}._t1 === c_{i+1}
```

这就是"端点区间的可复算关系"的最简单形式：**切割点数组本身就是所有片段元数据的唯一来源**，不需要任何额外索引。

---

## 6. 嵌套分割的可复算关系

### 6.1 递推规则（与层数无关的完整定义）

任何片段 `F` 都可用有序对 `(A,B)=(F._t1,F._t2)` 表示它在原曲线参数空间中的覆盖区间，其局部映射为 `π_F(u)=A+(B-A)u`。在 `F` 的局部参数 `k∈[0,1]` 处做一次 `F.split(k)`（单参形式取 `.left/.right`，或两参形式 `F.split(p,q)`）：

```
M = A + (B - A)·k

左子 L 的原区间 = [A, M]
右子 R 的原区间 = [M, B]

两参切片 F.split(p,q) 的原区间 = [ A+(B-A)·p,  A+(B-A)·q ]
```

因此一条嵌套分割路径可以用步骤序列 `steps = [{k, side:'L'|'R'}, ...]` 从根 `[0,1]` 折叠出最终区间，参考实现：

```js
function nestedRootInterval(steps) {
  let A = 0, B = 1;                 // 根曲线的 _t1/_t2
  for (const { k, side } of steps) {
    const M = A + (B - A) * k;     // 当前片段局部 k 对应的原参数
    if (side === "L") B = M;       // 取左子：上界收缩到 M
    else A = M;                    // 取右子：下界抬到 M
  }
  return [A, B];
}
// 片段局部 u -> 原参数
const toRoot = (F, u) => F._t1 + (F._t2 - F._t1) * u;
// 原参数 s -> 片段局部 u
const toLocal = (F, s) => (s - F._t1) / (F._t2 - F._t1);
```

### 6.2 实测的三层嵌套 worked example

```js
const C  = new Bezier(0,0, 0,1, 1,1, 1,0);
const S1 = C.split(0.4).right;          // 根区间 [0.4, 1]
const S2 = S1.split(0.25).left;         // 根区间 [0.4, 0.4+0.6*0.25=0.55]
const S3 = S2.split(0.6).right;         // 根区间 [0.4+0.15*0.6, 0.55] = [0.49000000000000005, 0.55]
```

运行结果与断言：

- `S1._t=[0.4,1]`、`S2._t=[0.4,0.55]`、`S3._t=[0.49000000000000005,0.55]`，与折叠公式逐位一致；
- `S3.get(u)` 与 `C.get(S3._t1+(S3._t2-S3._t1)u)` 在 `u=0,0.3,0.7,1` 差 ≤ 1e-11；
- `S3` 与一次性切片 `C.split(0.49000000000000005, 0.55)` 在 `u=0,0.5,1` 几何差 ≤ 1e-12 —— **嵌套分割等价于在根参数空间直接切同一个区间**，这正是编辑器可以"先任意层级切分、再统一回映"的根据；
- 在已映射片段上用两参形式 `S1.split(0.1,0.9)` 得到 `_t=[0.46,0.94]`，即 `[0.4+0.6·0.1, 0.4+0.6·0.9]`，规则同样成立。

### 6.3 长度的可加性（实测）

参数映射是仿射重参数化，弧长积分不变：

```
length(F) = ∫₀¹ ‖F'(u)‖ du = ∫_A^B ‖C'(s)‖ ds
```

实测根曲线 `C.length() = 2.0000000000000004`；`C.split(0.37)` 左右长度 `0.8006059999999999 + 1.1993940000000003 = 2`；切片 `C.split(0.2,0.7).length() = 0.82`，与对 `C'` 在 `[0.2,0.7]` 上 20000 段梯形积分 `0.8200000003` 吻合（Gauss 积分本身更准）。`PolyBezier.length()`（`src/poly-bezier.js:38-46`）就是对各片段 `length()` 求和，所以编辑器把所有片段放进一个 `PolyBezier` 即可得到原曲线总长，片段长度之和即各原参数区间弧长之和；若需要"按原参数 t 的弧长坐标"（如沿路径定距），则需自行做弧长累计/LUT，`_t` 映射本身不提供 t↔弧长的非线性换算。

---

## 7. 交点查询如何消费映射，以及 `reduce()` 的坐标框架重置

### 7.1 两条求交通道与返回值类型

**通道 A：直线/线段对象**（带 `p1,p2`）→ `Bezier.lineIntersects`（`src/bezier.js:850-859`）→ `utils.roots`（`src/utils.js:526-617`）把曲线对齐到直线后解多项式，返回**数值 t 数组**，再用点在线段包围盒内过滤。这里的 t 是**接收者 `this` 的局部参数**。

**通道 B：`Bezier` 曲线** → `Bezier.intersects`（`src/bezier.js:835-848`）先对双方调 `reduce()`，再 `curveintersects`（`src/bezier.js:879-902`）做包围盒配对，最后 `utils.pairiteration`（`src/utils.js:796-841`）递归二分。叶子终止条件与返回值（`src/utils.js:802-811`）：

```js
if (c1b.x.size + c1b.y.size < threshold && c2b.x.size + c2b.y.size < threshold) {
  return [
    (((r * (c1._t1 + c1._t2)) / 2) | 0) / r + "/" +
    (((r * (c2._t1 + c2._t2)) / 2) | 0) / r,
  ];   // r = 100000
}
```

即返回字符串 `"t侧1/t侧2"`，每个数是**该叶子片段 `_t1/_t2` 中点向零截断到 1e-5** 的结果。递归中每一层 `c1.split(0.5)` 的子片段通过 §3.3 自动继承映射，所以只要进入 `pairiteration` 的段是根曲线 `reduce()` 的产物（`_t` 在根空间），字符串里的数就是根参数空间的近似单元格中点。

这个值**不是高精度根解**：停止阈值 `threshold` 默认 `0.5`（坐标单位，见 `src/bezier.js:835-847` 与 `src/utils.js:800`），对单位量级曲线几层就到叶子；字符串还会按整串去重（`src/utils.js:836-838`），两侧中点不同的近似重复命中不会被合并。实测曲线 `C` 与水平二次线 `C2 = new Bezier(-1,0.5, 0.5,0.5, 2,0.5)`（即 `y=0.5` 直线）的精确交点参数为 `t=(1±1/√3)/2 ≈ 0.2113248654 / 0.7886751346`，而：

```
C.intersects(C2) = ["0.20531/0.3125", "0.20531/0.4375", "0.79843/0.6875"]
```

C 侧报告值偏差约 6e-3，且第一个交点因不同配对叶子产生两条记录。编辑器若需要精确交点，应把这些字符串当作**初值/归属线索**，再用 `C.get(t)` 距离扫描、Newton 迭代（`C.derivative`）或直线根解精化。

另外，`pairiteration` 本身**不做初始重叠配对**（配对过滤在 `curveintersects` 里）；直接调用它时，只要两侧包围盒都小于阈值就会输出中点字符串，哪怕几何上并不相交。实测 `utils.pairiteration(退化点 D, C.reduce()[1])` 返回 `["0/0.4325"]` 这种伪命中。编辑器应始终走 `Bezier.intersects` 或先做 `overlaps` 配对。

### 7.2 `reduce()` 会把 `_t` 重置为接收者局部框架（关键坑）

`reduce()`（`src/bezier.js:572-629`）是求交、自交、`outline` 的前置分段：

- 第一遍按 `extrema()` 根点切分，`this.split(t1,t2)` 本来会写入经过 `this._t1/_t2` 映射的根空间值，但紧接着被**无条件覆写**（`src/bezier.js:592-595`）：

  ```js
  segment = this.split(t1, t2);
  segment._t1 = t1;   // extrema 列表里的坐标，即 this 的局部参数
  segment._t2 = t2;
  pass1.push(segment);
  ```

- 第二遍以步长 `0.01` 把每个 pass1 段切成 `simple()` 段，元数据用 `utils.map(..., p1._t1, p1._t2)` 赋成 **pass1 框架（= 接收者局部框架）** 的坐标（`src/bezier.js:613-614, 623-624`）。

当接收者就是根曲线（`_t=[0,1]`）时，覆写前后数值相同，没有问题；**当接收者是路径编辑器切出的映射片段 `F`（`_t=[A,B]`）时，`F.reduce()` 及其驱动的 `F.intersects()` 产出的 t 全部落在 F 的局部 `[0,1]` 框架**，原始根映射 `[A,B]` 在 `reduce` 内部被丢掉。

端到端实测（编辑器工作流）：

```js
const FragA = C.split(0, 0.5);          // 捷径直接返回左片，FragA._t = [0, 0.5]
FragA.intersects(C2)
// => ["0.41062/0.3125", "0.41062/0.4375"]
//    第一列是 FragA 局部参数；用保存的映射回根：
FragA._t1 + (FragA._t2 - FragA._t1) * 0.41062   // = 0.20531
// 与 C.intersects(C2) 根空间报告的 "0.20531/..." 完全一致 ✅
```

对 `F = C.split(0.2,0.8)` 调 `F.reduce()` 得到 4 段，其 `_t` 为 `[0,0.4850…]、[0.4850…,0.5]、[0.5,0.9800…]、[0.9800…,1]`（F 局部），回映根空间分别约为 `[0.2,0.491]、[0.491,0.5]、[0.5,0.788]、[0.788,0.8]`，与原曲线极值/交点位置吻合。

### 7.3 编辑器侧的映射规则

对片段 `F` 上任何查询返回的参数（`F.get`/`F.project` 返回的 `p.t`、`F.lineIntersects` 的数值 t、`F.intersects` 字符串中属于 F 的那一列），统一回映：

```js
const toRoot = (F, u) => F._t1 + (F._t2 - F._t1) * u;

// 解析曲线-曲线字符串 "a/b"：a 属于左侧曲线，b 属于右侧曲线
function mapHit(hit, leftF, rightF) {
  const [a, b] = hit.split("/").map(Number);
  return {
    leftRootT:  toRoot(leftF, a),
    rightRootT: toRoot(rightF, b),
  };
}
```

更稳妥的两种组织方式：

1. **在原曲线上统一求交**：`C.intersects(other)` 的结果天然在根框架，再按命中 t 落入哪个 `[F_i._t1,F_i._t2]` 区间归属到片段；
2. **逐片段求交后回映**（本文 §7.2 的做法），并注意字符串是近似中点、需精化。若要让 `pairiteration` 直接产出根框架字符串，可在 `F.reduce()` 之后把每个分段的 `_t1/_t2` 手动再套一层 `F` 的仿射映射，再调用 `utils.pairiteration` / `F.curveintersects`。

长度则相反：**直接用 `F.length()` / `PolyBezier.length()`，不要对 t 做任何换算**（§6.3）。

---

## 8. 退化区间对后续几何查询的影响（实测）

### 8.1 退化的两种来源

- **严格退化（点片段）**：`split(0).left`、`split(1).right`、`split(0,0).left`、`split(1,1)`，或编辑器把两个切割位置放到同一参数；其特征是片段四个（或三个）控制点坐标全同，且 `_t1===_t2`。
- **数值近退化**：切割宽度小到使控制点差接近浮点 ULP。实测 `C.split(0.5, 0.5+1e-14)`：`_t=[0.5, 0.50000000000001]`（宽度 `9.99e-15`），端点坐标差约 `1.5e-14`（坐标量级 0.5 处 ULP≈`1.11e-16`，仅百余 ULP），`length()≈1.499e-14` 仍"正常"，但后续 `reduce()` 已返回 `[]`。

一个加重因素：点曲线的 `_linear` 判定并**不**为真。构造器用 `utils.align` 把控制点对齐到首尾连线后，以 `Σ|aligned.y| < baselength/50` 判定直线（`src/bezier.js:86-88`）；点曲线首尾距离 `baselength=0`，左侧和为 `0`，比较变成 `0 < 0` = `false`。于是点片段被当作"非直线曲线"进入 `normal/simple/reduce/outline` 等非线性链路。

### 8.2 逐查询实测行为（D = `C.split(0).left`，即位于 `(0,0)` 的三次点曲线，`_t=[0,0]`）

| 查询 / 下游 | 实测结果 | 影响 |
|---|---|---|
| 元数据映射 `toRoot(D,u)` | 恒为 `0`（`map` 对 `d2=0` 安全） | ✅ 映射本身不炸，所有嵌套后代 `_t` 坍缩为同一 T |
| `D.get(u)` / `D.compute` | 恒返回 `(0,0)` | ✅ 几何上就是点 |
| `D.length()` | `0`（导数控制点全 0，`arcfn` 得 0） | ✅ 长度贡献为 0 |
| `D.bbox()` | `{x:{min:0,mid:0,max:0,size:0}, y:{...size:0}}` | ✅ 零尺寸盒可用 |
| `D.project({x:0.5,y:0.5})` | `{x:0,y:0,t:0,d:√0.5≈0.7071}` | ✅ 返回点本身；但"最近参数"任意（所有 u 同点），t 恒为钳制后的 0 |
| `D.curvature(0)` | `{k:0,r:0}`（`num===0 || dnm===0` 守卫，`src/utils.js:691-693`） | ✅ 不产生 NaN |
| `D.normal(0)` / `D.normal(1)` | `{t:0, x:NaN, y:NaN}`（`0/0`，JSON 序列化为 `null`；`src/bezier.js:361-365`） | ❌ 法向失效 |
| `D.simple()` | `false`（`acos(NaN)` 比较 `NaN < π/3` 为假，`src/bezier.js:557-570`） | ❌ 简化判定失败 |
| `D.reduce()` | `[]`（见 §8.3 链路） | ❌ 所有依赖 reduce 的管线拿到空分段 |
| `D.intersects(C)`（D 是 C 的起点，严格落在 C 上） | `[]` | ❌ **漏报**：退化点与原曲线的重合 incidence 丢失 |
| `C.intersects(D)` | `[]`（内部 `D.reduce()=[]`） | ❌ 反向同样漏报 |
| `D.selfintersects()` | `[]` | ❌ |
| `D.lineIntersects(过 (0,0) 的水平线 y=0)` | `[]`；对照 `C.lineIntersects(同线)=[0,1]` | ❌ 常值控制 hull 使 `utils.roots` 的三次/二次退化分支返回空（`src/utils.js:563-570`），点在线上也不解出 |
| `D.outline(1)` | 抛 `TypeError: Cannot read properties of undefined (reading 'points')`（`fcurves[0]` 为 undefined，`src/bezier.js:807`） | ❌ 轮廓生成崩溃 |
| `D.scale(2)` | 不抛错，但返回控制点全为 `NaN` 的曲线（JSON 中为 `null`） | ❌ 静默产出坏几何，后续查询继续污染 |
| `D.offset(0,1)`（带距离） | 返回 `{c:(0,0), n:{x:NaN,y:NaN}, x:NaN, y:NaN}` | ❌ |
| 显式 `new Bezier(0,0,0,0,0,0,0,0)` 与二次点曲线 `new Bezier(3,3,3,3,3,3)` | 行为与 D 相同（`_linear=false`、normal NaN、reduce 0） | — |
| 近退化 `Tiny=C.split(0.5,0.5+1e-14)` | `length≈1.5e-14`、`simple()=true`，但 `reduce()=[]` | ❌ 浮点坍缩导致与严格退化相同的管线后果 |

### 8.3 `reduce()` 对退化区间返回空的内部链路

第二遍分段（`src/bezier.js:600-627`）以 `step=0.01` 推进：对退化 p1，`p1.split(t1,t2)` 得到的仍是全重合点片段，`segment.simple()` 因 NaN 恒为 `false`；于是 `t2 -= step` 回到 `t1`，命中

```js
if (abs(t1 - t2) < step) {
  // we can never form a reduction
  return [];          // 注意：这是 forEach 回调的 return，只跳过该 p1；pass2 保持空
}
```

（`src/bezier.js:608-611`）。`forEach` 结束后 `return pass2` 即 `[]`。于是：

- `Bezier.intersects` → `this.reduce()` 或 `curve.reduce()` 为空 → `curveintersects([...], ...)` 的配对循环不产生 pair → 返回 `[]`（`src/bezier.js:840-847, 882-901`）；
- `selfintersects` 的 `reduced.length-2 = -2`，循环不执行 → `[]`（`src/bezier.js:866-877`）；
- `outline` 对空 `reduced` 不产生 `fcurves`，随后 `fcurves[0].points[0]` 解引用 undefined 抛错（`src/bezier.js:756-807`）。

此外还有一层包围盒边界 convention 的漏报：`utils.bboxoverlap` 用 `abs(中心差) >= (尺寸和)/2` 判不重叠（`src/utils.js:751-763`），即**边界相切也算不重叠**。实测点 D 的零尺寸盒位于 `(0,0)`，而 `C.reduce()[0]`（根区间 `[0,0.365]`）的 bbox 恰为 `x.min=0,y.min=0`，`D.overlaps(red[0]) === false`。所以即使绕过 `reduce()` 直接喂 `pairiteration`，端点重合也可能在配对/递归过滤中被剔除（实测 `pairiteration(D, redC[0])=[]`；而对一个 bbox 同样很小的相邻段 `redC[1]` 直接调用会返回伪字符串 `"0/0.4325"`）。

### 8.4 编辑器侧的守卫与处理建议

在"切割 → 生成片段"之后、进入长度/交点/轮廓管线之前加一层净化：

```js
const EPS_T = 1e-10;          // 参数空间宽度阈值，按编辑器精度调整
const EPS_COORD = 1e-9;       // 坐标重合阈值（按画布坐标量级调整）

function isDegenerate(F) {
  const width = Math.abs(F._t2 - F._t1);
  if (width <= EPS_T) return true;
  const p0 = F.points[0];
  return F.points.every(p =>
    Math.abs(p.x - p0.x) <= EPS_COORD && Math.abs(p.y - p0.y) <= EPS_COORD);
}

function cutIntoFragments(C, cuts) {
  // cuts 为升序、且已钳制到 [0,1] 的切割参数，含 0 与 1
  const kept = [], points = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    let [a, b] = [cuts[i], cuts[i + 1]];
    if (b <= a) continue;                       // 丢弃逆序/零宽
    const F = C.split(a, b);                    // 两参形式返回 Bezier（b!==0）
    if (isDegenerate(F)) {
      points.push({ t: (a + b) / 2, at: C.get((a + b) / 2) });  // 降级为点标记
      continue;
    }
    kept.push(F);
  }
  return { fragments: kept, pointMarkers: points };
}
```

配套原则：

1. **退化片段降级为"点标记"参与编辑器数据模型**（它本身的几何就是一个点，长度 0）；不要把它传入 `intersects/outline/scale/normal` 链路；若业务上需要报告"该点与其他曲线的关系"，用点-曲线距离/投影（`F.project` 或 `C.project(point)`）或对原曲线做直线/曲线求交后按 t 归属，而不是对退化 `Bezier` 求交。
2. **切割位置去重与吸附**：对 `cuts` 做排序、去重（容差内合并）、钳制 `[0,1]`，避免 `split(1,0.5)` 式 NaN 与 `1e-14` 近退化。
3. **始终随片段保存根区间** `{ t0: F._t1, t1: F._t2 }`（或等价的仿射系数），所有查询结果按 §7.3 回映；序列化时 `_t1/_t2` 不会自动写入 SVG/JSON。
4. **求交结果精化**：把库返回的 `"ta/tb"` 当作近似单元格中点，用根曲线 `get/derivative` 做局部 Newton/二分；直线通道的数值 t 可直接使用但同样要过 `toRoot`。
5. **高阶曲线先降阶/自定义分割**：路径编辑器若可能载入四阶以上 Bezier，不要直接依赖 `split`（硬编码三次下标，实测切错）；应先用完整 de Casteljau 三角（参考 `hull` 对高阶的通用循环或 `utils.compute` 的高阶分支，`src/utils.js:156-171`）实现分割，或转换为三次段。
6. **若使用 `setRatios` 加权曲线**，注意 `split/hull` 只按原始控制点做 de Casteljau，与 `computeWithRatios` 的加权求值不一致；带 ratios 的编辑场景需要单独的分割推导。

---

## 9. 附：可直接复算的脚本

把下面内容保存为 `/tmp/subcurve-verify/repro.mjs`（项目是 `"type":"module"`，也可放在项目外任意目录），用 `node repro.mjs` 运行；它只依赖项目源码，不依赖 jest：

```js
import { Bezier } from "/srv/fb2/feng0732/0461-bezierjs-3-a05af98f/src/bezier.js";

const approx = (a, b, e = 1e-12) => Math.abs(a - b) <= e;
const C = new Bezier(0, 0, 0, 1, 1, 1, 1, 0);
let n = 0;
const ok = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name} ${extra}`); if (!cond) process.exitCode = 1; n++; };

// (1) 单次分割的元数据与几何恒等
const s = C.split(0.37);
ok("left  _t=[0,0.37]",  s.left._t1 === 0 && approx(s.left._t2, 0.37));
ok("right _t=[0.37,1]",  approx(s.right._t1, 0.37) && s.right._t2 === 1);
for (const [F, A, B] of [[s.left, 0, 0.37], [s.right, 0.37, 1]]) {
  for (const u of [0, 0.5, 1]) {
    const p = F.get(u), q = C.get(A + (B - A) * u);
    ok(`geometry F u=${u}`, approx(p.x, q.x) && approx(p.y, q.y));
  }
}

// (2) 切线链式法则 F'(u) = Δ * C'(A+Δu)
const dL = s.left.derivative(1), dCk = C.derivative(0.37);
ok("L'(1) = 0.37*C'(0.37)", approx(dL.x, 0.37 * dCk.x, 1e-10) && approx(dL.y, 0.37 * dCk.y, 1e-10));

// (3) 两参切片元数据
const ab = C.split(0.2, 0.7);
ok("split(0.2,0.7) _t=[0.2,0.7]", approx(ab._t1, 0.2) && approx(ab._t2, 0.7));

// (4) 嵌套折叠公式与一次性切片等价
const S1 = C.split(0.4).right;
const S2 = S1.split(0.25).left;
const S3 = S2.split(0.6).right;
ok("nested interval", approx(S3._t1, 0.49, 1e-15) && approx(S3._t2, 0.55, 1e-15),
   `got [${S3._t1},${S3._t2}]`);
const oneShot = C.split(S3._t1, S3._t2);
for (const u of [0, 0.5, 1]) {
  const p = S3.get(u), q = oneShot.get(u);
  ok(`nested==oneshot u=${u}`, approx(p.x, q.x) && approx(p.y, q.y));
}

// (5) 长度可加
ok("length additivity", approx(C.length(), s.left.length() + s.right.length(), 1e-9),
   `C=${C.length()} sum=${s.left.length() + s.right.length()}`);

// (6) 退化区间行为
const D = C.split(0).left;
ok("degenerate metadata", D._t1 === 0 && D._t2 === 0);
ok("degenerate length 0", D.length() === 0);
ok("degenerate reduce()=[]", D.reduce().length === 0);
ok("degenerate intersects C -> []", Array.isArray(D.intersects(C)) && D.intersects(C).length === 0);
console.log("D.normal(0) =", D.normal(0), "(x/y 为 NaN)");
try { D.outline(1); ok("D.outline throws", false); }
catch (e) { ok("D.outline throws TypeError", e.constructor.name === "TypeError"); }

// (7) 求交字符串的局部框架回映
const C2 = new Bezier(-1, 0.5, 0.5, 0.5, 2, 0.5);
const FragA = C.split(0, 0.5);
const rootHits = C.intersects(C2);
const fragHits = FragA.intersects(C2);
const mapped = fragHits.map(h => { const [u] = h.split("/").map(Number); return FragA._t1 + (FragA._t2 - FragA._t1) * u; });
ok("frag hit maps to root report", rootHits[0].startsWith("0.20531") && approx(mapped[0], 0.20531, 1e-5),
   `root=${rootHits[0]} mapped=${mapped[0]}`);

console.log(`\n${n} checks executed`);
```

本次分析实际使用的完整复算脚本（含二次/3D/四阶对照、近退化、`pairiteration` 直调、provenance 传播检查等 61 条断言）保存在会话外临时目录 `/tmp/subcurve-verify/verify.mjs`，运行结果为 `61 passed, 0 failed`；仓库测试基线为 `33 passed`。

---

## 10. 关键代码位置索引

| 主题 | 位置 |
|---|---|
| `_t1/_t2` 默认值 | `src/bezier.js:91-92` |
| `split(t1,t2)` 全流程与捷径 | `src/bezier.js:435-472` |
| de Casteljau 三角 `hull()` 与 q 下标 | `src/bezier.js:411-433` |
| 左右片段控制点组装 | `src/bezier.js:446-456` |
| `_t1/_t2` 映射绑定 | `src/bezier.js:459-462` |
| 两参第二刀重映射 | `src/bezier.js:465-471` |
| `utils.map` 仿射映射 | `src/utils.js:278-284` |
| 导数控制点 `derive` | `src/utils.js:233-251` |
| `length` Gauss-Legendre 积分 | `src/utils.js:265-276`、`src/bezier.js:214-216` |
| `reduce()` 两遍分段与 `_t` 覆写 | `src/bezier.js:572-629`（覆写 `593-594`；回映 `613-614,623-624`；退化早退 `608-611`） |
| 曲线求交入口与配对 | `src/bezier.js:835-902` |
| `pairiteration` 叶子字符串编码 | `src/utils.js:796-841`（`802-811`） |
| 直线求交与多项式根退化分支 | `src/bezier.js:850-859`、`src/utils.js:526-617`（`563-570`） |
| 法向 `0/0` 产生 NaN | `src/bezier.js:361-365` |
| `simple()` 端点法向夹角判定 | `src/bezier.js:557-570` |
| `outline` 对 reduce 结果的解引用 | `src/bezier.js:756-815`（崩溃点 `807`） |
| 包围盒重叠的边界约定 | `src/utils.js:751-763` |
| 投影返回局部 t | `src/bezier.js:274-303` |
| `PolyBezier.length` 片段求和 | `src/poly-bezier.js:38-46` |
