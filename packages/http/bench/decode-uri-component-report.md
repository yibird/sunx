# Bun URL 组件解码

`fastDecodeURIComponent(input: string): string` 先定位第一个 `%`。没有 `%` 时返回原字符串。第一个 `%` 出现在 64 个 UTF-16 码元之后时，保留字面前缀，只把后缀交给原生解码。其他输入直接交给原生解码。阈值取自本次验证的候选方案。

```ts
import { fastDecodeURIComponent } from "@sunxjs/http";

fastDecodeURIComponent("%E6%B1%89%E5%AD%97+%2B"); // "汉字++"
```

## 语义与实现成本

ECMAScript 先对实参执行 `ToString`，再逐个处理 UTF-16 码元。它复制所有字面码元，包括 `+`、字面 Unicode 和孤立代理码元。`%HH` 接受大小写十六进制，转义的保留字符、NUL 和 BOM 都会解码。一个多字节字符的字节必须来自连续的 `%HH`。不完整或非十六进制转义、孤立延续字节、过长编码、转义的代理码点和超过 U+10FFFF 的值都会抛出 `URIError`。`%25` 只解码一次。第一个 `%` 前的码元不会参与任何转义，所以可按该位置切分。运行时收到非字符串时也交给原生函数执行强制转换。异常栈的位置随调用点而变。 [ECMAScript `decodeURIComponent`](https://tc39.es/ecma262/multipage/global-object.html#sec-decodeuricomponent-encodeduricomponent) · [ECMAScript `Decode`](https://tc39.es/ecma262/multipage/global-object.html#sec-decode)

测试版本的 JavaScriptCore 会逐码元读取输入，并通过 `StringBuilder` 构造结果。无转义时让原生函数执行这段工作，成本主要来自扫描和复制。转义稀疏时还要读取并校验十六进制。转义密集时，字节转换、UTF-8 校验和 UTF-16 输出占更多工作。基线 Mixed 的独立 CPU profile 中，138 个归到函数节点的采样有 137 个落在原生 `decodeURIComponent`。 [Bun 使用的 JavaScriptCore 源码](https://github.com/oven-sh/WebKit/blob/98ba5155977261a0fdb17431816ab17b7fff031b/Source/JavaScriptCore/runtime/JSGlobalObjectFunctions.cpp#L2416-L2548)

| 候选方案 | 测量前的预期 | 实现成本 |
| --- | --- | --- |
| `includes` 查找 `%` | 无转义时省下原生构造，转义输入多一次查找 | 低，一次内建查找和原生回退 |
| `indexOf` 代替 `includes` | 预期无转义速度接近，额外得到第一处转义位置 | 低，一次内建查找 |
| 专门解码单个 ASCII `%HH` | 稀疏输入可省原生调用，长前缀可直接复用 | 中，需校验两个十六进制码元以及第二个 `%`，并拼接结果 |
| 循环解码所有 ASCII 转义 | 密集 ASCII 输入可省 UTF-8 检查 | 中，逐段查找、校验、切片和拼接，遇到其他字节时回退 |
| 原生只解码第一个 `%` 开始的长后缀 | 从原生逐码元扫描中移除长字面前缀，切片和拼接存在固定成本 | 低，复用第一次查找的位置，UTF-8 和错误仍由原生处理 |
| 批量解码密集 UTF-8 后缀 | 可能用一次 `TextDecoder` 调用抵消逐字符解码成本 | 高，需先验证 `%HH` 并分配 `Uint8Array`，还须保留 BOM、处理非法 UTF-8 和回退 |

`TextDecoder` 实验只处理连续转义到字符串末尾的后缀，使用 `fatal: true` 和 `ignoreBOM: true`，错误交回原生函数。把原字符串一并编码为 UTF-8 会改变孤立代理码元，所以候选方案在 UTF-16 层拼接字面前缀。 [WHATWG Encoding Standard](https://encoding.spec.whatwg.org/#interface-textdecoder)

## 基准方法

环境为 Windows 11 Pro build 26300、Intel Core i5-13400、16 逻辑核、Bun `1.5.0-canary.1+086e1593d`。每组有 256 个输入。Mixed 固定交错 144 个普通 URL、64 个稀疏转义、20 个中文、12 个 Emoji、10 个密集 ASCII 转义和 6 个长 URL。Mixed-compact 用 6 个普通 URL 替换这 6 个长 URL，其余分布相同。短 URL 长 2–7 个码元。长 URL 长 2,029–4,551 个码元，涵盖无转义、尾部单转义、长 ASCII 转义尾部和长中文转义尾部。URL 和路径字符串均作为 `decodeURIComponent` 的输入语料。

计时使用 Bun 官方文档推荐的 `Bun.nanoseconds()`。每个样本在一个新的 Bun 进程中验证全部输出，并预热至少 100 ms。进程依次执行，各轮旋转实现顺序。计时循环读取每项输出的长度和中点码元，并校验累加值。统计包含这两次读取。加载、正确性检查和预热在计时区间外。试跑时共享进程的样本波动较大，以下数据取自改用独立进程后的复测。机器负载有波动，报告保留每轮范围。这里测的是函数吞吐量。 [Bun Benchmarking](https://bun.com/docs/project/benchmarking)

## 单项优化迭代

每轮在相同语料上成对比较，至少 5 个样本，每个样本至少 60 ms。所有候选都通过同一套差分测试。`index` 是需要第一个 `%` 偏移的候选的对照。数据单位为 ns/次，括号内是 Mixed 的最小值和最大值。

| 轮次 | 对照 → 尝试 | Mixed | 主要观察与决定 |
| --- | --- | --- | --- |
| 1 | 原生 → `includes` | 211.04 [205.95, 217.75] → 115.55 [114.72, 117.50] | 普通 URL 128.12 → 7.71。保留无 `%` 路径。 |
| 2 | `includes` → `index` | 118.96 [114.60, 181.51] → 120.60 [114.78, 164.19] | 单独换扫描 API 的收益不稳定。`indexOf` 用于后续需要偏移的方案。 |
| 3 | `index` → `single-ascii` | 116.34 [114.06, 120.28] → 105.89 [101.64, 109.61] | 稀疏组 88.20 → 96.46，短 URL 29.48 → 37.61。弃用专用 ASCII 解析，保留对长前缀的优化动机。 |
| 4 | `index` → `ascii-runs` | 116.56 [114.63, 131.61] → 241.77 [219.33, 254.12] | 密集 ASCII 183.72 → 1,149.38。弃用逐段拼接。 |
| 5 | `index` → `suffix` | 167.73 [128.11, 232.35] → 138.22 [97.72, 175.13] | 长 URL 3,221.26 → 2,043.61。首轮 Mixed 有波动，等待复测。 |
| 6 | `index` → `dense-utf8` | 118.36 [117.54, 132.49] → 131.49 [129.71, 138.01] | 密集 ASCII 181.07 → 182.49，中文 112.01 → 184.33。弃用字节缓冲区方案。 |
| 7 | `index` → `suffix`，9 样本复测 | 117.91 [116.28, 172.61] → 88.58 [87.03, 127.18] | 长 URL 2,818.23 → 1,374.90，稀疏组 87.11 → 87.73。保留长前缀路径。 |

最终实现保留无 `%` 返回和长前缀切分。其余实现可通过基准文件重跑。

## 最终结果

两组复测采用相反的起始顺序，每组 7 轮，每样本至少 85 ms。表中给出合并后 14 个样本的中位数与全范围。两组 Mixed 的中位数分别是原生 209.75 和 212.38 ns，自定义 87.63 和 88.27 ns。两组共执行 365,471,744 次并消费其结果，语料校验错误为 0。

| 语料 | 原生 ns/次 [范围] | 自定义 ns/次 [范围] | 原生 → 自定义，百万次/秒 |
| --- | ---: | ---: | ---: |
| Mixed | 210.41 [206.07, 216.31] | 87.75 [86.39, 98.87] | 4.75 → 11.40 |
| Mixed-compact | 137.16 [132.61, 201.24] | 58.92 [57.88, 82.39] | 7.29 → 16.97 |
| 普通 URL | 125.46 [122.08, 129.90] | 7.27 [6.96, 10.80] | 7.97 → 137.53 |
| 稀疏转义 | 86.57 [84.03, 127.12] | 86.63 [84.24, 93.69] | 11.55 → 11.54 |
| 密集 ASCII 转义 | 170.70 [169.36, 174.51] | 174.04 [171.21, 181.40] | 5.86 → 5.75 |
| 中文 | 112.40 [110.70, 152.80] | 114.19 [111.21, 183.68] | 8.90 → 8.76 |
| Emoji | 99.52 [98.10, 144.85] | 102.58 [99.83, 127.36] | 10.05 → 9.75 |
| 短 URL | 45.90 [45.31, 46.38] | 29.31 [28.60, 31.91] | 21.79 → 34.12 |
| 长 URL | 3,373.29 [3,227.16, 4,427.33] | 1,375.77 [1,328.33, 1,462.09] | 0.30 → 0.73 |

Mixed 吞吐量是原生的 2.40 倍，移除长 URL 后仍是 2.33 倍。普通 URL 和长字面前缀贡献了主要收益。稀疏转义基本持平。密集转义、中文和 Emoji 组的中位耗时高约 2.0%、1.6% 和 3.1%。这些语料的第一个 `%` 靠前，增加一次查找后仍会走原生解码。结果适用于此 Bun 版本和给定语料分布。

## 内存

每个子进程预先创建 20,000 个不同的扁平输入和同样大小的结果数组，两次 `fullGC()` 快照之间填充并保留结果，读取中点以匹配计时基准。每组测 3 个独立进程。`plain` 的输入全是字面文本。`late` 在同样的长字面前缀后带 `%2B`。下表是填充结果前后的留存堆增量中位数。

| 语料 | 原生留存堆增量 | 自定义留存堆增量 | 字符串对象增量，原生 → 自定义 |
| --- | ---: | ---: | ---: |
| `plain` | 2,095,153 B | 10,924 B | 20,004 → 4 |
| `late` | 2,095,153 B | 2,420,490 B | 20,004 → 20,004 |

扁平无转义输入复用原字符串，试验中少留存约 2.08 MB 和 20,000 个字符串对象。长前缀切分需要切片和拼接，`late` 试验多留存约 325 kB。提前返回的路径本身不创建字节缓冲区、数组或结果字符串，内部查找仍可能将延迟拼接的输入展开。拼接结果及切片所用的表示由 JavaScriptCore 决定。GC 快照只反映存活对象，无法统计调用期间的累计分配、临时峰值或未保留结果的分配量。Bun 的堆快照接口不提供这里所需的分配采样。 [Bun `HeapStats`](https://bun.com/reference/bun/jsc/HeapStats) · [Bun 堆分析选项](https://bun.com/docs/project/benchmarking#heap-profiling)

## 复现

```sh
bun test packages/http/test/decode-uri-component.test.ts
bun run packages/http/bench/decode-uri-component.bench.ts
bun run packages/http/bench/decode-uri-component-memory.bench.ts native plain
bun run packages/http/bench/decode-uri-component-memory.bench.ts fast plain
bun run packages/http/bench/decode-uri-component-memory.bench.ts native late
bun run packages/http/bench/decode-uri-component-memory.bench.ts fast late
```

基准接受 `--json`，输出样本、吞吐量、操作数、错误数和输入长度。`DECODE_URI_VARIANTS` 指定逗号分隔的 `native,fast,includes,index,single-ascii,ascii-runs,dense-utf8`。`DECODE_URI_CASE` 筛选语料，`DECODE_URI_ROUNDS` 和 `DECODE_URI_SAMPLE_MS` 调整复测次数与最短采样时长。第 5、7 轮的 `suffix` 就是 `fast`。使用 `DECODE_URI_VARIANT` 指定一个候选后，可以对它重跑差分测试。差分测试覆盖所有 65,792 种单字节和双字节转义组合、固定种子的混合字符串和随机 UTF-8 序列、长前缀边界、多个语言样本及 JS 强制转换。测试比较返回字符串或异常原型和名称。
