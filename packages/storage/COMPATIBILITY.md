# @sunxjs/storage 兼容性说明

**状态：pre-1.0。当前不承诺 semver。**

## 公共入口

- 公共运行时入口仅为 `packages/storage/index.ts` 与测试契约入口 `packages/storage/src/testing/contracts.ts`（`@sunxjs/storage/testing`）。
- `src/` 下其余深路径与 `Storage` 构造函数内部参数不属于稳定公共契约。
- 公共运行时导出清单由 `test/public-api.test.ts` 固定，无默认导出（`default`）。

## 运行时与依赖约束

- 运行时基线为 Bun 1.5.0+（依赖原生 `Bun.file`、`Bun.write`、`Bun.S3Client` 与 `Bun.CryptoHasher`）。
- 仅依赖 `@sunxjs/core`，不引入任何第三方运行时依赖。

## Key 与前缀语义

- 所有 Key 统一使用 `/` 分隔符；默认 `allowLeadingSlash: true` 自动去除单个前导 `/`。
- 拒绝 `\0`、ASCII 控制字符（`0x00–0x1F`、`0x7F`）、反斜杠 `\`、Windows 盘符（`[A-Za-z]:`）、UNC 前缀 `//`、`.` / `..` 路径段、`//` 空段与末尾 `/`。
- `maxKeyLength` 默认 `1024`（按 UTF-8 字节长度计算），同时约束合并命名空间前缀后的物理 Key 长度。
- `Storage` 配置 `prefix` 后，所有读写、复制、移动、删除与列举均隔离在该前缀边界（`${prefix}/`）内，对外返回剥离前缀后的逻辑 Key。
- `scope(subPrefix)` 返回共享底层驱动与根生命周期的轻量视图；关闭根 `Storage` 会使所有子视图失效，关闭子视图不会关闭根 `Storage` 或底层驱动。

## Range 与流式语义

- `StorageRange` 采用半开区间 `[start, end)`（与 `Blob.slice` / `Uint8Array.subarray` / `S3File.slice` 一致）；省略 `end` 时读至对象末尾。
- `start >= size` 或 `start === end` 返回 0 字节空流；`metadata.size` 始终表示完整对象的字节大小。
- `maxObjectSize` 对 `ReadableStream` 采用逐块计数透传，不将完整流先缓存在内存中；超过上限立即取消上游流并抛出 `StorageSizeLimitError`。

## 驱动能力与资源所有权

- 驱动不支持 `presign` 时必须省略该方法或显式抛出 `StorageCapabilityError`，不得返回占位链接。
- `LocalStorageDriver` 与 `MemoryStorageDriver` 支持通过 `options.presign` 注入自定义签名函数以适配自建下载/上传网关。
- `LocalStorageDriver` 的 `contentType` 在 `stat`/`get`/`list` 时按文件扩展名推断，不在用户目录中写入额外隐藏 sidecar 文件；`etag` 基于 `size` 与 `mtimeMs` O(1) 生成。
- `S3StorageDriver` 支持传入配置创建内置 `Bun.S3Client`，也支持通过 `options.client` 注入兼容 `S3ClientLike` 的外部客户端；注入的客户端不由驱动拥有或关闭。
- `S3StorageDriver` 默认在 `delete()` 前通过 `exists()` 校验存在性以严格遵守布尔返回契约；配置 `skipExistenceCheckOnDelete: true` 可跳过额外 `HEAD` 请求直接执行 `DELETE`。
- `Storage.deleteMany()`、`LocalStorageDriver.deleteMany()` 与 `S3StorageDriver.deleteMany()` 均自动对 Key 去重并以有界并发（单批最多 16 个）批量执行。
- `Storage` 默认只关闭自己自动创建的默认 `MemoryStorageDriver`；外部传入的驱动除非显式设置 `ownsDriver: true`，否则不由 `Storage.close()` 关闭。
- `StorageManager` 默认只关闭由自身依据 `StorageOptions` 创建的磁盘实例；外部直接传入的 `Storage` 实例不由管理器代为关闭。

## Core 集成与观测

- `StorageModule.forRoot()` 与 `StorageModule.forRootAsync()` 均同时导出 `Storage`（默认磁盘）与 `StorageManager`（多磁盘注册表），并在调用期与工厂解析期校验配置外层结构。
- `Storage` 与 `StorageManager` 均实现 `onApplicationShutdown()`、`onModuleDestroy()`、`dispose()` 与 `[Symbol.asyncDispose]()`，且 `close()` 幂等。
- 结构化日志仅单次通过 `packageLogger(logger, "storage")` 包裹，默认携带 `package: "storage"` 与稳定 `event`（如 `storage.putFailed`），不在日志上下文中默认打印原始业务 Key。
- 支持通过 `observer` 与 `observers` 配置单个或多个 `StorageObserver`（合并按顺序执行）；其同步异常与异步 Promise 拒绝均彼此隔离，不影响主流程与其他观测器。

## 错误契约

所有存储错误均继承自 `StorageError`（包含 `StorageConfigurationError`、`StorageKeyError`、`StorageNotFoundError`、`StorageDriverError`、`StorageCapabilityError`、`StorageSizeLimitError`、`StorageClosedError`）；调用方应使用 `instanceof` 分类，不要解析错误消息文本。
