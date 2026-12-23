---
title: 核心类与对象操作 API
---

# 核心类与对象操作 API

`@sunxjs/storage` 对外只暴露一组高度内聚的核心类与纯函数：

- **`Storage` / `createStorage()`**：面向业务的对象读写门面，负责 Key 校验、前缀隔离、体积上限、元数据冻结、观测与释放。
- **`StorageManager` / `createStorageManager()`**：管理多个命名磁盘的强类型注册表。
- **`StorageModule`**：面向 `@sunxjs/core` DI 容器的动态模块封装（`forRoot` / `forRootAsync`）。
- **5 个键与 MIME 工具函数**：`normalizeStorageKey`、`normalizeStoragePrefix`、`joinStorageKey`、`stripStoragePrefix`、`inferContentType`。

---

## 1. `Storage` 核心门面 API

通过 `createStorage(options?)`、注入默认 `Storage` 或调用 `manager.disk("...")` 获取实例。

### 只读属性

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| `driverName` | `string` | 底层驱动的稳定标识名（如 `"memory"`、`"local"`、`"s3"`） |
| `prefix` | `string` | 当前实例绑定的规范化命名空间前缀（无前缀时为 `""`） |
| `closed` | `boolean` | 当前实例（或其父级根 `Storage`）是否已关闭 |

### 写入方法

| 方法签名 | 说明 |
| --- | --- |
| `put(key: string, data: StorageData, options?: StoragePutOptions): Promise<StorageObjectMetadata>` | 写入或覆盖对象，返回**深度冻结**的逻辑元数据。支持 `string \| Uint8Array \| ArrayBuffer \| ArrayBufferView \| Blob \| ReadableStream<Uint8Array>` |
| `putJson(key: string, value: unknown, options?: StoragePutOptions): Promise<StorageObjectMetadata>` | 将 `value` 通过 `JSON.stringify` 序列化为 UTF-8 并写入，默认 `contentType: "application/json; charset=utf-8"`。`value` 为 `undefined` 或不可序列化（如纯函数/Symbol）时抛出 `StorageConfigurationError`；循环引用或 `BigInt` 序列化失败时抛出 `StorageError`（携带 `cause`） |

**`StoragePutOptions` 配置项：**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `contentType` | `string` | 显式 MIME 类型；省略时自动通过 `inferContentType(key)` 按扩展名推断 |
| `contentDisposition` | `string` | 下载响应头（例如 `attachment; filename="report.pdf"`） |
| `contentEncoding` | `string` | 内容编码头（例如 `"gzip"`） |
| `cacheControl` | `string` | 可选缓存控制头（由支持的驱动透传或保存） |
| `acl` | `StorageAcl` | S3 兼容访问控制列表（`"private"`、`"public-read"`、`"public-read-write"`、`"aws-exec-read"`、`"authenticated-read"`、`"bucket-owner-read"`、`"bucket-owner-full-control"`、`"log-delivery-write"`） |
| `customMetadata` | `Readonly<Record<string, string>>` | 自定义键值元数据（`MemoryStorageDriver` 与 `LocalStorageDriver` 支持持久化；`S3StorageDriver` 传入非空对象时抛出 `StorageCapabilityError`） |

### 读取方法

| 方法签名 | 不存在时行为 | 说明 |
| --- | --- | --- |
| `get(key: string, options?: StorageGetOptions): Promise<StorageReadResult \| undefined>` | 返回 `undefined` | 返回冻结的 `{ body: ReadableStream<Uint8Array>, metadata: StorageObjectMetadata }` |
| `getOrThrow(key: string, options?: StorageGetOptions): Promise<StorageReadResult>` | 抛出 `StorageNotFoundError` | 同 `get()`，适合确认对象应当存在的场景 |
| `getBytes(key: string, options?: StorageGetOptions): Promise<Uint8Array \| undefined>` | 返回 `undefined` | 消费流并返回完整连续 `Uint8Array` |
| `getText(key: string, options?: StorageGetOptions): Promise<string \| undefined>` | 返回 `undefined` | 按 UTF-8 解码完整文本 |
| `getJson<T = unknown>(key: string, options?: StorageGetOptions): Promise<T \| undefined>` | 返回 `undefined` | 解码并执行 `JSON.parse`；JSON 非法时抛出 `StorageError`（`cause` 为 `SyntaxError`） |
| `getStream(key: string, options?: StorageGetOptions): Promise<ReadableStream<Uint8Array> \| undefined>` | 返回 `undefined` | 直接返回可读字节流，省略外层包装对象 |

**`StorageGetOptions` 与 `StorageRange`：**

- `options.range?: { readonly start: number; readonly end?: number }`：半开区间 **`[start, end)`**（与 `Blob.slice` / `Uint8Array.subarray` 语义完全一致）。`start` 从 `0` 开始且包含，`end` 不包含；省略 `end` 读至文件末尾。
- 当 `start >= size` 或 `start === end` 时，所有内置驱动均返回 **0 字节空流**，不报错。
- 当 `start < 0`、`end < start` 或非整数时，立即抛出 `StorageConfigurationError`。

### 元数据、删除、复制与移动

| 方法签名 | 说明 |
| --- | --- |
| `stat(key: string): Promise<StorageObjectMetadata \| undefined>` | 查询冻结对象元数据（`key`、`size`、`contentType?`、`etag?`、`lastModified?`、`customMetadata?`）；不存在返回 `undefined` |
| `exists(key: string): Promise<boolean>` | 判断对象是否存在 |
| `delete(key: string): Promise<boolean>` | 删除单个对象；原本存在且已删除返回 `true`，否则返回 `false` |
| `deleteMany(keys: readonly string[]): Promise<number>` | 自动去重后批量删除，返回实际删除数量；驱动未实现原生 `deleteMany()` 时自动按并发上限 `16` 分批回退 |
| `copy(sourceKey: string, destinationKey: string, options?: StorageCopyOptions): Promise<StorageObjectMetadata>` | 复制对象；源不存在抛出 `StorageNotFoundError`。驱动未实现原生 `copy()` 时自动走流式 `get → put` 回退，并严格遵守 `maxObjectSize` |
| `move(sourceKey: string, destinationKey: string, options?: StorageCopyOptions): Promise<StorageObjectMetadata>` | 先复制到目标 Key，**确认复制成功后才删除源对象**；源与目标逻辑 Key 相同时绝不误删自身（无元数据覆盖时直接返回现有元数据） |

`StorageCopyOptions` 支持按需覆盖目标对象的 `contentType`、`contentDisposition`、`contentEncoding`、`acl` 与 `customMetadata`。

### 分页列举、预签名与前缀沙箱

| 方法签名 | 说明 |
| --- | --- |
| `list(options?: StorageListOptions): Promise<StorageListResult>` | 按 `prefix`、`delimiter`（常用 `"/"`）、`limit`（默认 `1000`）与 `cursor` 分页列举，返回冻结的 `{ objects, prefixes, cursor?, truncated }`，所有 Key 与前缀已自动剥离当前命名空间 |
| `listAll(options?: Omit<StorageListOptions, "cursor">): AsyncIterable<StorageObjectMetadata>` | 自动按 `cursor` 翻页遍历全部匹配对象的异步迭代器，省去手写分页循环 |
| `presign(key: string, options?: StoragePresignOptions): Promise<string>` | 生成预签名 URL。支持 `method`（`"GET" \| "PUT" \| "HEAD" \| "DELETE"`，默认 `"GET"`）、`expiresInSeconds`（默认取 `defaultPresignExpiresInSeconds`，即 `900`）、`contentType`、`contentDisposition`、`acl`。驱动不支持时诚实抛出 `StorageCapabilityError` |
| `scope(prefix: string): Storage` | 派生绑定子前缀的轻量沙箱视图，可无限多层嵌套（总物理 Key 长度受 `maxKeyLength` 限制）。共享父实例的底层驱动、观测器数组与根生命周期；关闭子视图仅关闭自身，不会影响父实例或其他兄弟视图 |

### 生命周期与资源释放

| 方法 | 说明 |
| --- | --- |
| `close(): Promise<void>` | 幂等关闭当前实例；若当前为根实例且 `ownsDriver: true`，同步调用 `driver.close?.()` |
| `onApplicationShutdown()` / `onModuleDestroy()` | `@sunxjs/core` 生命周期钩子，应用停止或启动回滚时自动触发 `close()` |
| `dispose()` / `[Symbol.asyncDispose]()` | 支持 `@sunxjs/core` `Disposable` 契约与 TypeScript `await using` 语法 |

:::warning 元数据不可变契约

`Storage` 返回的每一份 `StorageObjectMetadata`（包括嵌套的 `customMetadata`）以及 `StorageListResult` 均已通过 `Object.freeze` 冻结。若需要修改元数据字段，请浅拷贝后再变更，避免在严格模式下触发 `TypeError`。

:::

---

## 2. `StorageManager` 多磁盘注册表 API

当业务需要按安全级别、成本或存储引擎划分多个磁盘时，使用 `createStorageManager()` 或多磁盘模式 `StorageModule.forRoot({ disks: ... })`。

| 方法 / 属性 | 类型 / 签名 | 说明 |
| --- | --- | --- |
| `defaultName` | `readonly Disks` | 当前默认磁盘的名称 |
| `default` | `Storage` | 默认磁盘实例；管理器关闭后访问抛出 `StorageClosedError` |
| `closed` | `boolean` | 管理器是否已关闭 |
| `disk(name?: Disks)` | `Storage` | 按名称获取磁盘（省略时返回默认磁盘）；名称未注册时抛出 `StorageConfigurationError`，已关闭时抛出 `StorageClosedError` |
| `has(name: string)` | `name is Disks` | 类型守卫，判断指定磁盘名是否已注册 |
| `names()` | `readonly Disks[]` | 返回所有已注册磁盘名的冻结数组 |
| `close()` | `Promise<void>` | 幂等关闭所有由本管理器创建的磁盘（不代为关闭外部传入的 `Storage` 实例）；若多个磁盘关闭抛错，汇总抛出 `AggregateError` |
| 生命周期钩子 | `onApplicationShutdown` / `onModuleDestroy` / `dispose` / `[Symbol.asyncDispose]` | 与 `Storage` 一致，全部幂等委托至 `close()` |

### 默认磁盘解析规则

1. 若显式提供 `default`，必须存在于 `disks` 中，否则立即抛出 `StorageConfigurationError`。
2. 未提供 `default` 但 `disks` 包含 `"default"` 键时，自动选择 `"default"`。
3. 未提供 `default` 且 `disks` 仅有 1 个磁盘时，自动将该唯一磁盘设为默认磁盘。
4. 配置了多个磁盘、既无 `"default"` 键又未指定 `default` 时，构造期立即抛出 `StorageConfigurationError`（Fail-Fast）。

---

## 3. 键安全规范化与 MIME 推断工具函数

`@sunxjs/storage` 导出 5 个零副作用的纯函数，供自定义驱动、权限中间件或 CDN URL 构造器直接复用，确保与 `Storage` 门面规则完全一致：

| 函数签名 | 说明 |
| --- | --- |
| `normalizeStorageKey(key: string, options?: NormalizeStorageKeyOptions): string` | 规范化并校验对象逻辑 Key；默认剥离单个前导 `/`，拒绝尾部 `/` 与各类危险路径 |
| `normalizeStoragePrefix(prefix: string \| undefined, options?: NormalizeStoragePrefixOptions): string` | 规范化前缀；`undefined` 或 `""` 返回 `""`；默认去除末尾 `/`，设置 `preserveTrailingSlash: true` 时保留单个末尾 `/`（用于 `list()` 区分目录边界） |
| `joinStorageKey(prefix: string \| undefined, key: string, options?: NormalizeStorageKeyOptions): string` | 安全拼接前缀与逻辑 Key 为物理 Key，并校验合并后的总 UTF-8 字节长度不超过 `maxKeyLength` |
| `stripStoragePrefix(physicalKey: string, prefix: string \| undefined, options?: NormalizeStorageKeyOptions): string \| undefined` | 从物理 Key 中剥离命名空间前缀还原为逻辑 Key；若不属于该前缀边界，安全返回 `undefined` |
| `inferContentType(key: string): string \| undefined` | 根据文件扩展名推断标准 MIME 类型（内置 37 种常见文本、配置、图片、音视频、字体、文档与压缩格式）；无扩展名或未知扩展名返回 `undefined` |

### 强制拦截的非法 Key 规则（触发 `StorageKeyError`）

| 非法形态 | 示例 | 原因 |
| --- | --- | --- |
| 空字符串或非字符串 | `""`、`undefined` | 必须是非空字符串 |
| NUL 或 ASCII 控制字符 | `"a\0b.txt"`、`"a\nb.txt"` | 拦截 `0x00–0x1F` 与 `0x7F` 注入 |
| 反斜杠分隔符 | `"dir\\file.txt"` | 统一要求使用 `/` 分隔符 |
| 路径穿越段 | `"../secret"`、`"a/./b"` | 拦截 `.` 与 `..` 路径段 |
| Windows 盘符与 UNC 路径 | `"C:/foo"`、`"//server/share"` | 跨平台绝对路径与共享路径隔离 |
| 空路径段或重复前导斜杠 | `"a//b.txt"`、`"//a.txt"` | 防止路径歧义 |
| 尾部斜杠（仅限 Key） | `"folder/"` | 对象 Key 不能以 `/` 结尾（前缀可用 `preserveTrailingSlash: true`） |
| 禁用前导斜杠时出现 `/` | `"/a.txt"`（`allowLeadingSlash: false`） | 严格禁止前导 `/` |
| 超出最大 UTF-8 字节数 | 超过 `maxKeyLength`（默认 `1024` 字节） | 对齐 S3 对象键字节上限 |

---

## 4. 综合示例：JSON 存取、Range 切片、多层 `scope()` 与键工具

```ts
// core-api-demo.ts — 运行命令：bun run core-api-demo.ts
import {
  createStorage,
  inferContentType,
  joinStorageKey,
  normalizeStorageKey,
  normalizeStoragePrefix,
  stripStoragePrefix,
} from "@sunxjs/storage";

await using root = createStorage({ prefix: "saas" });

// 1. 多层 scope() 沙箱隔离：物理 Key 自动拼接为 saas/tenants/acme/exports/...
const acmeExports = root.scope("tenants/acme").scope("exports");
console.log("视图前缀:", acmeExports.prefix); // "saas/tenants/acme/exports"

// 2. putJson / getJson 与自定义元数据
await acmeExports.putJson("2026/q1.json", { orders: 1280, revenue: 492000 }, {
  customMetadata: { generatedBy: "billing-worker" },
});
const report = await acmeExports.getJson<{ orders: number; revenue: number }>("2026/q1.json");
const meta = await acmeExports.stat("2026/q1.json");
console.log("报表:", report, "逻辑 Key:", meta?.key, "元数据:", meta?.customMetadata);

// 3. 半开区间 Range 读取：[start, end)
await acmeExports.put("2026/log.txt", "0123456789abcdef");
const slice = await acmeExports.getText("2026/log.txt", { range: { start: 4, end: 10 } });
const tail = await acmeExports.getText("2026/log.txt", { range: { start: 10 } });
console.log("切片:", slice, "尾部:", tail); // "456789" "abcdef"

// 4. 分页列举与 listAll()
const page = await acmeExports.list({ prefix: "2026/", limit: 10 });
console.log("2026/ 下对象:", page.objects.map((o) => o.key));

// 5. 5 个键与 MIME 纯函数
const normalized = normalizeStorageKey("/avatars/u-42.webp"); // "avatars/u-42.webp"
const ns = normalizeStoragePrefix("/tenants/acme/"); // "tenants/acme"
const dirPrefix = normalizeStoragePrefix("logs/2026/", { preserveTrailingSlash: true }); // "logs/2026/"
const physical = joinStorageKey(ns, normalized); // "tenants/acme/avatars/u-42.webp"
const logical = stripStoragePrefix(physical, ns); // "avatars/u-42.webp"
const mime = inferContentType("assets/logo.svg"); // "image/svg+xml"
console.log({ normalized, ns, dirPrefix, physical, logical, mime });
```

---

## 下一步

- 深入三大内置存储驱动的配置细节、云厂商配方与安全边界：阅读 **[内置存储驱动](/infra/storage/drivers)**。
- 查看 HTTP 206 Range 播放、Multipart 流式上传与预签名直传实战：阅读 **[多磁盘与生产实践](/infra/storage/production-guide)**。
