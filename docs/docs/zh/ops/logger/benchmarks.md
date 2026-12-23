# 性能基准测试（Bun & Node.js）

在 **Bun `1.5.0`** 与 **Node.js `24.10.0`**（Windows `10.0.26300` x64，Intel Core i5-13400F 16 逻辑 CPU，31.9 GiB RAM，物理 P 核 `CPUs 0–3` 隔离绑核，5 轮中位数）下，将 `@sunxjs/logger`（默认生产配置：`mask: true`、`useAsyncContext: true`）与 **`pino 10.4.0`**、**`winston 3.19.0`**、**`bunyan 1.8.15`**、**`tslog 5.5.1`** 及 **`log4js 6.9.1`** 进行独立子进程端到端对比。

## Bun `1.5.0` 吞吐与延迟（中位数）

| 场景 | `@sunxjs/logger` | `@sunxjs/logger (template)` | `pino 10.4.0` | `log4js 6.9.1` | `bunyan 1.8.15` | `winston 3.19.0` | `tslog 5.5.1` | template vs `pino` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `debug`（禁用门控） | **240.3M/s (`4.2 ns`, raw `218.5M/s`)** | 93.2M/s (`10.7 ns`) | 207.1M/s (`4.8 ns`) | 16.2M/s | 41.7M/s | 1.01M/s | 119.3M/s | 45% |
| `info`（无上下文） | **22.77M/s (`43.9 ns`, raw `20.86M/s`)** | 21.19M/s (`47.2 ns`, p50 `31.3 ns`) | 5.02M/s (`199.1 ns`) | 1.74M/s | 0.79M/s | 0.60M/s | 0.39M/s | **422%** |
| `info`（扁平 3 键） | 7.14M/s (`140.0 ns`) | **12.05M/s (`83.0 ns`, p50 `56.3 ns`)** | 2.48M/s (`403.8 ns`) | 1.54M/s | 0.57M/s | 0.42M/s | 0.25M/s | **487%** |
| `child.info`（静态 + 3 键） | 5.69M/s (`175.7 ns`) | **9.99M/s (`100.1 ns`, p50 `54.7 ns`)** | 2.50M/s (`399.9 ns`) | 1.44M/s | 0.51M/s | 0.37M/s | 0.20M/s | **399%** |
| `info`（嵌套 + 脱敏） | 5.78M/s (`173.1 ns`) | **7.12M/s (`140.5 ns`, p50 `96.9 ns`)** | 2.07M/s (`483.5 ns`) | 1.49M/s | 0.52M/s | 0.35M/s | 0.24M/s | **344%** |
| `error`（`Error` + 1 键） | 2.06M/s (`485.8 ns`, raw `2.05M/s`) | **2.08M/s (`480.1 ns`, p50 `346.9 ns`)** | 0.55M/s (`1,831.2 ns`) | 1.19M/s | 0.54M/s | 0.32M/s | 0.07M/s | **381%** |
| 异步文件写入（20k 行 + flush） | 1,116k/s (`17.93 ms`, raw `1,092k/s`) | **1,561k/s (`12.81 ms`)** | 286k/s (`69.89 ms`) | 35k/s | 39k/s | 34k/s | 33k/s | **546%** |

- **Ready / Peak RSS（Bun `1.5.0`）**：`@sunxjs/logger` Ready `25.4 MiB` / Peak **`69.4 MiB`**（template `25.6 / 69.6 MiB`；raw **`24.8`** / `73.3 MiB`）；`log4js` `27.4 / 67.4 MiB`；`bunyan` `26.0 / 70.2 MiB`；`pino` `26.2 / 81.4 MiB`；`tslog` `25.4 / 181.1 MiB`；`winston` `25.1 / 2,379.0 MiB`。

## Node.js `24.10.0` 吞吐与延迟（中位数）

| 场景 | `@sunxjs/logger` | `@sunxjs/logger (template)` | `pino 10.4.0` | `log4js 6.9.1` | `bunyan 1.8.15` | `winston 3.19.0` | `tslog 5.5.1` | template vs `pino` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `debug`（禁用门控） | 102.9M/s (`9.7 ns`, raw `125.5M/s`) | 126.4M/s (`7.9 ns`) | **151.0M/s (`6.6 ns`)** | 11.3M/s | 77.1M/s | 0.51M/s | 59.2M/s | 84% |
| `info`（无上下文） | 23.36M/s (`42.8 ns`, raw `20.30M/s`) | **26.36M/s (`37.9 ns`, p50 `35.9 ns`)** | 5.39M/s (`185.4 ns`) | 0.48M/s | 0.43M/s | 0.33M/s | 0.23M/s | **489%** |
| `info`（扁平 3 键） | 4.52M/s (`221.4 ns`) | **8.65M/s (`115.6 ns`, p50 `98.4 ns`)** | 2.07M/s (`483.0 ns`) | 0.48M/s | 0.33M/s | 0.24M/s | 0.15M/s | **418%** |
| `child.info`（静态 + 3 键） | 3.75M/s (`266.4 ns`) | **8.82M/s (`113.4 ns`, p50 `76.6 ns`)** | 1.89M/s (`529.8 ns`) | 0.36M/s | 0.36M/s | 0.19M/s | 0.12M/s | **467%** |
| `info`（嵌套 + 脱敏） | 3.38M/s (`296.2 ns`) | **4.84M/s (`206.5 ns`, p50 `153.1 ns`)** | 1.60M/s (`624.8 ns`) | 0.44M/s | 0.36M/s | 0.20M/s | 0.16M/s | **303%** |
| `error`（`Error` + 1 键） | **2.31M/s (`432.5 ns`, raw `2.18M/s`)** | 2.28M/s (`438.7 ns`, p50 `334.4 ns`) | 0.65M/s (`1,545.8 ns`) | 0.35M/s | 0.37M/s | 0.14M/s | 0.05M/s | **352%** |
| 异步文件写入（20k 行 + flush） | 1,171k/s (`17.08 ms`, raw `1,133k/s`) | **1,715k/s (`11.66 ms`)** | 163k/s (`122.69 ms`) | 22k/s | 146k/s | 95k/s | 79k/s | **1,052%** |

- **Ready / Peak RSS（Node.js `24.10.0`）**：`@sunxjs/logger (template)` Ready `52.6 MiB` / Peak **`82.7 MiB`（全榜最低）**（标准版 **`52.5`** / `97.8 MiB`；raw **`52.5`** / `97.8 MiB`）；`pino` `53.4 / 99.1 MiB`；`log4js` `54.1 / 101.7 MiB`；`bunyan` `53.5 / 105.9 MiB`；`tslog` `53.0 / 270.9 MiB`；`winston` `53.0 / 2,092.5 MiB`。

> 公平性说明：所有第三方日志库仅安装至系统临时目录，每组 `(runtime, framework)` 在独立子进程中执行并在采样前校验合法 NDJSON 输出（`nested` 下 `@sunxjs/logger` 与显式配置 `redact: ["password"]` 的 `pino` 均校验脱敏生效；`file` 校验落盘总行数精确为 20,000）。`pino` 异步文件端使用 `pino.destination({ sync: false, minLength: 4096 })`，`winston` 使用 `transports.Stream` + 64 KiB `createWriteStream` 规避 `readable-stream` 在 Bun 1.5 上的 `writeAfterEnd` 竞态。

## 本地复现

```sh
bun run build                                                       # Node.js 运行时使用 dist 产物
bun run bench:logger                                                # 同时运行 Bun 与 Node.js 全量对比
bun packages/logger/bench/logger-framework.bench.ts --runtime bun   # 仅运行 Bun
bun run --cwd packages/logger bench                                 # @sunxjs/logger 内部微基准
```

进一步了解底层热路径设计与生产容量调优参数，请参阅 [架构性能与基准数据](/reference/performance) 与 [HTTP 框架基准测试对比](/reference/benchmarks)。
