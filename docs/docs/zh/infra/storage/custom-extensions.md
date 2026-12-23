---
title: 自定义驱动、可观测与错误
---

# 自定义驱动、可观测与错误

`@sunxjs/storage` 的扩展性源于极简正交的 `StorageDriver` 契约：底层驱动只需处理物理 Key 的存取、删除与列举，而 Key 安全校验、前缀沙箱、体积上限、元数据冻结、异常包装与操作观测全部由 `Storage` 门面统一完成。

本章覆盖 4 块核心扩展能力：
1. 门面与 `StorageDriver` 职责边界
2. 从零实现自定义驱动（`SqliteStorageDriver`）与透明加密装饰器（`EncryptedStorageDriver`）
3. 旁路可观测模型（`StorageObserver` & `StorageObservation`）
4. 完整 8 类 `StorageError` 错误体系与业务映射实践

---

## 1. 门面与 `StorageDriver` 的职责边界

| 职责 | 由 `Storage` 门面统一处理 | 由 `StorageDriver` 实现 |
| --- | --- | --- |
| 关闭状态检查（`StorageClosedError`） | 自动拦截 | 如持有句柄/连接，实现幂等的 `close?()` |
| Key / 前缀安全校验与规范化 | 自动调用 `normalizeStorageKey` / `normalizeStoragePrefix` | 若驱动也可能被独立调用，复用同一组工具函数 |
| `prefix` 与 `scope()` 沙箱隔离 | 自动拼接物理 Key，返回结果自动剥离前缀 | 只处理收到的物理 Key |
| `maxObjectSize` 体积上限保护 | 已知大小预检 + 流式逐块计数并取消上游 + 复制检查 | 无需关心（驱动级配额除外） |
| 元数据不可变（`Object.freeze`） | 自动冻结返回对象与 `customMetadata` | 返回 `StorageObjectMetadata` 即可 |
| 异常包装与结构化日志 | 非 `StorageError` 自动包装为 `StorageDriverError` 并记录错误日志 | 缺失对象返回 `undefined` / `false`；I/O 失败直接抛出 |
| 旁路观测（`StorageObserver`） | 自动统计耗时、字节数、结果分类并隔离观测器异常 | 零埋点侵入 |
| 批量删除 `deleteMany` | 驱动未实现时自动去重并以并发 `16` 逐个调用 `delete()` | **可选**：后端支持原生批量/事务删除时实现 |
| 对象复制 `copy` / 移动 `move` | 驱动未实现 `copy` 时自动走流式 `get → put` 回退；`move` 统一编排 | **可选**：后端支持服务端零拷贝时实现 |
| 预签名 `presign` | 校验 `method` / `expiresInSeconds`；驱动未实现时抛出 `StorageCapabilityError` | **可选**：仅在后端支持预签名时实现 |
| 核心接口（`name` + 6 个必需方法） | 委托至底层驱动 | **必需**：`name`、`put`、`get`、`stat`、`exists`、`delete`、`list` |

---

## 2. 示例 1：从零实现 `SqliteStorageDriver`

单机或边缘服务经常希望把小文件、配置快照和业务数据放进同一个 SQLite 文件中以便单文件备份和事务删除。下面基于 Bun 内置的 `bun:sqlite` 实现一份完整可运行的 `SqliteStorageDriver`（支持 `Range` 切片、`delimiter` 折叠、游标分页、事务批量删除、库内 `copy()` 与可选 `presign()`）：

```ts
// sqlite-storage-driver.ts
import { Database } from "bun:sqlite";
import {
  inferContentType,
  normalizeStorageKey,
  normalizeStoragePrefix,
  StorageCapabilityError,
  StorageNotFoundError,
  type StorageCopyOptions,
  type StorageData,
  type StorageDriver,
  type StorageGetOptions,
  type StorageListOptions,
  type StorageListResult,
  type StorageObjectMetadata,
  type StoragePresignOptions,
  type StoragePutOptions,
  type StorageReadResult,
} from "@sunxjs/storage";

export interface SqliteStorageDriverOptions {
  /** SQLite 文件路径，默认 `":memory:"` */
  readonly filename?: string;
  /** 驱动标识名，默认 `"sqlite"` */
  readonly name?: string;
  /** 可选自定义预签名 URL 回调；未提供时调用 `presign()` 抛出 `StorageCapabilityError` */
  readonly presign?: (key: string, options?: StoragePresignOptions) => string | Promise<string>;
}

interface ObjectRow {
  key: string;
  body: Uint8Array;
  size: number;
  content_type: string | null;
  etag: string;
  last_modified: number;
  custom_metadata: string | null;
}

interface MetaRow {
  key: string;
  size: number;
  content_type: string | null;
  etag: string;
  last_modified: number;
  custom_metadata: string | null;
}

const TEXT_ENCODER = new TextEncoder();

async function readStorageData(data: StorageData): Promise<Uint8Array> {
  if (typeof data === "string") return TEXT_ENCODER.encode(data);
  if (data instanceof Uint8Array) return data.slice();
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());

  const reader = data.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const copy = bytes.byteLength === 0 ? undefined : bytes.slice();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (copy) controller.enqueue(copy);
      controller.close();
    },
  });
}

function sha256Etag(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return `"${hasher.digest("hex")}"`;
}

function rowToMetadata(row: MetaRow): StorageObjectMetadata {
  const customMetadata = row.custom_metadata
    ? (JSON.parse(row.custom_metadata) as Record<string, string>)
    : undefined;
  return Object.freeze({
    key: row.key,
    size: row.size,
    ...(row.content_type ? { contentType: row.content_type } : {}),
    etag: row.etag,
    lastModified: new Date(row.last_modified),
    ...(customMetadata ? { customMetadata: Object.freeze(customMetadata) } : {}),
  });
}

export class SqliteStorageDriver implements StorageDriver {
  readonly name: string;
  readonly #db: Database;
  readonly #presign?: (key: string, options?: StoragePresignOptions) => string | Promise<string>;
  #closed = false;

  constructor(options: SqliteStorageDriverOptions = {}) {
    this.name = options.name?.trim() || "sqlite";
    this.#presign = options.presign;
    this.#db = new Database(options.filename ?? ":memory:", { create: true });
    this.#db.run("PRAGMA journal_mode = WAL;");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS storage_objects (
        key TEXT PRIMARY KEY,
        body BLOB NOT NULL,
        size INTEGER NOT NULL,
        content_type TEXT,
        etag TEXT NOT NULL,
        last_modified INTEGER NOT NULL,
        custom_metadata TEXT
      );
    `);
  }

  async put(
    key: string,
    data: StorageData,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedKey = normalizeStorageKey(key);
    const bytes = await readStorageData(data);
    const contentType = options?.contentType ?? inferContentType(normalizedKey) ?? null;
    const etag = sha256Etag(bytes);
    const lastModified = Date.now();
    const customMetadataJson = options?.customMetadata
      ? JSON.stringify(options.customMetadata)
      : null;

    this.#db
      .query(
        `INSERT OR REPLACE INTO storage_objects
         (key, body, size, content_type, etag, last_modified, custom_metadata)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .run(normalizedKey, bytes, bytes.byteLength, contentType, etag, lastModified, customMetadataJson);

    return rowToMetadata({
      key: normalizedKey,
      size: bytes.byteLength,
      content_type: contentType,
      etag,
      last_modified: lastModified,
      custom_metadata: customMetadataJson,
    });
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key);
    const row = this.#db
      .query<ObjectRow, [string]>("SELECT * FROM storage_objects WHERE key = ?1")
      .get(normalizedKey);
    if (!row) return undefined;

    const fullBytes = row.body instanceof Uint8Array ? row.body : new Uint8Array(row.body);
    const slice = options?.range
      ? fullBytes.subarray(options.range.start, options.range.end)
      : fullBytes;

    return Object.freeze({
      body: bytesToStream(slice),
      metadata: rowToMetadata(row),
    });
  }

  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    const normalizedKey = normalizeStorageKey(key);
    const row = this.#db
      .query<MetaRow, [string]>(
        "SELECT key, size, content_type, etag, last_modified, custom_metadata FROM storage_objects WHERE key = ?1",
      )
      .get(normalizedKey);
    return row ? rowToMetadata(row) : undefined;
  }

  async exists(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key);
    const row = this.#db
      .query<{ found: number }, [string]>("SELECT 1 AS found FROM storage_objects WHERE key = ?1")
      .get(normalizedKey);
    return row !== null;
  }

  async delete(key: string): Promise<boolean> {
    const normalizedKey = normalizeStorageKey(key);
    const result = this.#db.query("DELETE FROM storage_objects WHERE key = ?1").run(normalizedKey);
    return result.changes > 0;
  }

  /** 原生事务批量删除：单次提交完成全部删除并返回实际删除数量 */
  async deleteMany(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const uniqueKeys = Array.from(new Set(keys.map((k) => normalizeStorageKey(k))));
    const stmt = this.#db.query("DELETE FROM storage_objects WHERE key = ?1");
    const runBatch = this.#db.transaction((batch: string[]) => {
      let deleted = 0;
      for (const k of batch) {
        if (stmt.run(k).changes > 0) deleted++;
      }
      return deleted;
    });
    return runBatch(uniqueKeys);
  }

  /** 原生库内复制：无需将字节流回应用层 */
  async copy(
    sourceKey: string,
    destinationKey: string,
    options?: StorageCopyOptions,
  ): Promise<StorageObjectMetadata> {
    const src = normalizeStorageKey(sourceKey);
    const dst = normalizeStorageKey(destinationKey);
    const source = this.#db
      .query<ObjectRow, [string]>("SELECT * FROM storage_objects WHERE key = ?1")
      .get(src);
    if (!source) throw new StorageNotFoundError(src);

    const contentType =
      options?.contentType ?? source.content_type ?? inferContentType(dst) ?? null;
    const customMetadataJson = options?.customMetadata
      ? JSON.stringify(options.customMetadata)
      : source.custom_metadata;
    const lastModified = Date.now();

    this.#db
      .query(
        `INSERT OR REPLACE INTO storage_objects
         (key, body, size, content_type, etag, last_modified, custom_metadata)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .run(dst, source.body, source.size, contentType, source.etag, lastModified, customMetadataJson);

    return rowToMetadata({
      key: dst,
      size: source.size,
      content_type: contentType,
      etag: source.etag,
      last_modified: lastModified,
      custom_metadata: customMetadataJson,
    });
  }

  /** 支持 prefix、delimiter 目录折叠与 base64url 游标分页 */
  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const prefix = normalizeStoragePrefix(options?.prefix, { preserveTrailingSlash: true });
    const delimiter = options?.delimiter ?? "";
    const limit = options?.limit ?? 1000;
    const after = options?.cursor
      ? Buffer.from(options.cursor, "base64url").toString("utf8")
      : undefined;

    const rows = this.#db
      .query<MetaRow, []>(
        "SELECT key, size, content_type, etag, last_modified, custom_metadata FROM storage_objects ORDER BY key COLLATE BINARY",
      )
      .all();

    type Entry =
      | { kind: "object"; sortKey: string; meta: StorageObjectMetadata }
      | { kind: "prefix"; sortKey: string };

    const entries: Entry[] = [];
    const seenPrefixes = new Set<string>();

    for (const row of rows) {
      if (prefix && !row.key.startsWith(prefix)) continue;
      if (delimiter) {
        const rest = row.key.slice(prefix.length);
        const idx = rest.indexOf(delimiter);
        if (idx !== -1) {
          const commonPrefix = prefix + rest.slice(0, idx + delimiter.length);
          if (!seenPrefixes.has(commonPrefix)) {
            seenPrefixes.add(commonPrefix);
            entries.push({ kind: "prefix", sortKey: commonPrefix });
          }
          continue;
        }
      }
      entries.push({ kind: "object", sortKey: row.key, meta: rowToMetadata(row) });
    }

    entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));

    const remaining = after === undefined ? entries : entries.filter((e) => e.sortKey > after);
    const truncated = remaining.length > limit;
    const page = truncated ? remaining.slice(0, limit) : remaining;
    const nextCursor =
      truncated && page.length > 0
        ? Buffer.from(page[page.length - 1]!.sortKey, "utf8").toString("base64url")
        : undefined;

    return Object.freeze({
      objects: Object.freeze(page.filter((e) => e.kind === "object").map((e) => e.meta)),
      prefixes: Object.freeze(page.filter((e) => e.kind === "prefix").map((e) => e.sortKey)),
      ...(nextCursor ? { cursor: nextCursor } : {}),
      truncated,
    });
  }

  /** 未配置自定义回调时诚实抛出 StorageCapabilityError */
  presign(key: string, options?: StoragePresignOptions): string | Promise<string> {
    const normalizedKey = normalizeStorageKey(key);
    if (!this.#presign) {
      throw new StorageCapabilityError("presign", this.name);
    }
    return this.#presign(normalizedKey, options);
  }

  /** 幂等关闭连接 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
```

---

## 3. 示例 2：装饰器模式（透明 AES-256-GCM 加密驱动）

借助装饰器模式，你可以无侵入地包装任意底层驱动（`MemoryStorageDriver`、`LocalStorageDriver`、`S3StorageDriver` 或 `SqliteStorageDriver`），统一叠加客户端加密、压缩或审计能力。

下面的 `EncryptedStorageDriver` 采用 Web Crypto `AES-256-GCM`：

- 每次写入生成独立 12 字节随机 IV，信封格式 `[4B 魔数 "SXE1"][12B IV][密文 + 16B GCM 标签]`（固定开销 32 字节）。
- 将规范化物理 `key` 作为 AAD 绑定进 GCM 认证标签，防止密文被跨 Key 掉包重放。
- 故意省略 `copy()` 让门面走 `get → put` 用新 Key / 新 IV 重新加密；故意对 `presign()` 抛出 `StorageCapabilityError` 避免直接暴露密文。

```ts
// encrypted-storage-driver.ts
import {
  normalizeStorageKey,
  StorageCapabilityError,
  type StorageData,
  type StorageDriver,
  type StorageGetOptions,
  type StorageListOptions,
  type StorageListResult,
  type StorageObjectMetadata,
  type StoragePutOptions,
  type StorageReadResult,
} from "@sunxjs/storage";

const MAGIC = new Uint8Array([0x53, 0x58, 0x45, 0x31]); // "SXE1"
const IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const ENVELOPE_OVERHEAD = MAGIC.byteLength + IV_LENGTH + GCM_TAG_LENGTH; // 32 bytes
const TEXT_ENCODER = new TextEncoder();

async function toBytes(data: StorageData): Promise<Uint8Array> {
  if (typeof data === "string") return TEXT_ENCODER.encode(data);
  if (data instanceof Uint8Array) return data.slice();
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());

  const reader = data.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const copy = bytes.byteLength === 0 ? undefined : bytes.slice();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (copy) controller.enqueue(copy);
      controller.close();
    },
  });
}

export class EncryptedStorageDriver implements StorageDriver {
  readonly name: string;
  readonly #inner: StorageDriver;
  readonly #keyPromise: Promise<CryptoKey>;

  constructor(inner: StorageDriver, rawSecret32Bytes: Uint8Array) {
    if (rawSecret32Bytes.byteLength !== 32) {
      throw new RangeError("AES-256-GCM key must be exactly 32 bytes.");
    }
    this.#inner = inner;
    this.name = `encrypted(${inner.name})`;
    const keyCopy = rawSecret32Bytes.slice();
    this.#keyPromise = crypto.subtle.importKey("raw", keyCopy, { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
  }

  async put(
    key: string,
    data: StorageData,
    options?: StoragePutOptions,
  ): Promise<StorageObjectMetadata> {
    const normalizedKey = normalizeStorageKey(key);
    const plaintext = await toBytes(data);
    const cryptoKey = await this.#keyPromise;
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));

    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: TEXT_ENCODER.encode(normalizedKey) },
        cryptoKey,
        plaintext,
      ),
    );

    const envelope = new Uint8Array(MAGIC.byteLength + IV_LENGTH + ciphertext.byteLength);
    envelope.set(MAGIC, 0);
    envelope.set(iv, MAGIC.byteLength);
    envelope.set(ciphertext, MAGIC.byteLength + IV_LENGTH);

    const rawMeta = await this.#inner.put(normalizedKey, envelope, options);
    return this.#toPlaintextMetadata(rawMeta, plaintext.byteLength);
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | undefined> {
    const normalizedKey = normalizeStorageKey(key);
    const raw = await this.#inner.get(normalizedKey);
    if (!raw) return undefined;

    const envelope = await toBytes(raw.body);
    if (
      envelope.byteLength < ENVELOPE_OVERHEAD ||
      envelope[0] !== MAGIC[0] ||
      envelope[1] !== MAGIC[1] ||
      envelope[2] !== MAGIC[2] ||
      envelope[3] !== MAGIC[3]
    ) {
      throw new Error(`Storage object "${normalizedKey}" is not a valid SXE1 encrypted envelope.`);
    }

    const iv = envelope.subarray(MAGIC.byteLength, MAGIC.byteLength + IV_LENGTH);
    const ciphertext = envelope.subarray(MAGIC.byteLength + IV_LENGTH);
    const cryptoKey = await this.#keyPromise;

    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: TEXT_ENCODER.encode(normalizedKey) },
        cryptoKey,
        ciphertext,
      ),
    );

    const slice = options?.range
      ? plaintext.subarray(options.range.start, options.range.end)
      : plaintext;

    return Object.freeze({
      body: bytesToStream(slice),
      metadata: this.#toPlaintextMetadata(raw.metadata, plaintext.byteLength),
    });
  }

  async stat(key: string): Promise<StorageObjectMetadata | undefined> {
    const raw = await this.#inner.stat(key);
    return raw ? this.#toPlaintextMetadata(raw) : undefined;
  }

  exists(key: string): Promise<boolean> {
    return this.#inner.exists(key);
  }

  delete(key: string): Promise<boolean> {
    return this.#inner.delete(key);
  }

  deleteMany(keys: readonly string[]): Promise<number> {
    if (typeof this.#inner.deleteMany === "function") {
      return this.#inner.deleteMany(keys);
    }
    return Promise.all(keys.map((k) => this.#inner.delete(k))).then(
      (results) => results.filter(Boolean).length,
    );
  }

  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const raw = await this.#inner.list(options);
    return Object.freeze({
      objects: Object.freeze(raw.objects.map((meta) => this.#toPlaintextMetadata(meta))),
      prefixes: raw.prefixes,
      ...(raw.cursor === undefined ? {} : { cursor: raw.cursor }),
      truncated: raw.truncated,
    });
  }

  /** 透明加密对象不支持直链预签名，诚实声明能力缺失 */
  presign(): never {
    throw new StorageCapabilityError("presign", this.name);
  }

  close(): Promise<void> | void {
    return this.#inner.close?.();
  }

  #toPlaintextMetadata(raw: StorageObjectMetadata, knownPlainSize?: number): StorageObjectMetadata {
    const size = knownPlainSize ?? Math.max(0, raw.size - ENVELOPE_OVERHEAD);
    return Object.freeze({ ...raw, size });
  }
}
```

直接套在任意驱动外部使用：

```ts
import { createStorage, S3StorageDriver } from "@sunxjs/storage";
import { EncryptedStorageDriver } from "./encrypted-storage-driver.ts";

const secretKey = Buffer.from(process.env.STORAGE_ENCRYPTION_KEY_HEX!, "hex"); // 32 bytes
const encryptedS3 = new EncryptedStorageDriver(
  new S3StorageDriver({ bucket: "sensitive-contracts" }),
  secretKey,
);

const vault = createStorage({ driver: encryptedS3, ownsDriver: true });
await vault.put("contracts/c-001.pdf", pdfBytes); // 落盘到 S3 时已自动完成 AES-256-GCM 加密
```

---

## 4. 旁路可观测（`StorageObserver`）

`Storage` 会在每次公共 API 调用结束后向 `observer` / `observers` 发出冻结的 `StorageObservation`。

### `StorageObservation` 字段参考

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `operation` | `StorageOperation` | `"put" \| "get" \| "stat" \| "exists" \| "delete" \| "deleteMany" \| "copy" \| "move" \| "list" \| "presign" \| "close"` |
| `driver` | `string` | 底层驱动名称（`driver.name`） |
| `outcome` | `StorageOperationOutcome` | `"success"`（命中/成功）、`"miss"`（对象不存在或删除 0 项）、`"error"`（抛出异常） |
| `duration` | `number` | 操作耗时（毫秒） |
| `bytes` | `number \| undefined` | 本次操作涉及的对象字节数（如 `put` / `get` / `stat` / `copy` / `move`） |
| `error` | `unknown` | `outcome === "error"` 时的异常对象 |

:::info 隐私保护与故障隔离

- `StorageObservation` **刻意不包含原始业务 Key**，既防止用户 ID / 文件名进入监控标签引发高基数爆炸，也避免 PII 信息泄露。
- 观测器中的同步抛错与异步 Promise 拒绝均会被 `Storage` 严格吞并隔离，绝不会影响正常业务调用，也不会阻断同一列表中其他观测器执行。
- 多个磁盘可在 `StorageManagerOptions` 顶层统一配置 `observer` / `observers`，未单独覆盖的磁盘自动继承；`scope()` 子视图与根实例共享观测器列表。

:::

### 自定义 `StorageObserver` 示例

```ts
import {
  createStorage,
  MemoryStorageDriver,
  type StorageObservation,
  type StorageObserver,
} from "@sunxjs/storage";

interface OpStats {
  count: number;
  misses: number;
  errors: number;
  bytes: number;
  totalDuration: number; // 累计耗时（毫秒）
}

class LatencyAndThroughputObserver implements StorageObserver {
  readonly stats = new Map<string, OpStats>();

  onOperation(obs: StorageObservation): void {
    const key = `${obs.driver}:${obs.operation}`;
    const entry = this.stats.get(key) ?? {
      count: 0,
      misses: 0,
      errors: 0,
      bytes: 0,
      totalDuration: 0,
    };
    entry.count++;
    entry.totalDuration += obs.duration;
    if (obs.bytes !== undefined) entry.bytes += obs.bytes;
    if (obs.outcome === "miss") entry.misses++;
    if (obs.outcome === "error") entry.errors++;
    this.stats.set(key, entry);
  }
}

const metricsObserver = new LatencyAndThroughputObserver();
await using storage = createStorage({
  driver: new MemoryStorageDriver(),
  // 可与 @sunxjs/observability 的 storageTelemetry(...) 同时组合放入 observers 数组
  observers: [metricsObserver],
  ownsDriver: true,
});

await storage.putJson("reports/q1.json", { revenue: 128000 });
await storage.get("reports/q1.json");
await storage.get("reports/missing.json"); // outcome === "miss"

console.log(Object.fromEntries(metricsObserver.stats));
```

---

## 5. 完整错误体系（8 类 `StorageError`）

`@sunxjs/storage` 所有公开异常均继承自 `StorageError`。请在业务代码或全局 `ErrorFilter` 中使用 `instanceof` 与强类型字段分流，**不要解析 `error.message` 文本**：

```text
StorageError (基类，含 cause?)
├── StorageConfigurationError  (配置、磁盘名、Range、list/presign 参数或驱动对象非法)
├── StorageKeyError            (Key/前缀语法非法、超长或本地软链接逃逸)
├── StorageNotFoundError       (附加字段: key)
├── StorageDriverError         (附加字段: operation, driver, cause?)
├── StorageCapabilityError     (附加字段: capability, driver)
├── StorageSizeLimitError      (附加字段: maxBytes, actualBytes?)
└── StorageClosedError         (在已关闭的 Storage、子视图或 StorageManager 上调用)
```

| 错误类 | 附加只读字段 | 典型触发场景 | 推荐 HTTP / 业务处理 |
| --- | --- | --- | --- |
| `StorageError` | `cause?` | 所有存储错误的基类；`putJson()` 序列化失败或 `getJson()` 解析非法 JSON 时也会抛出此错误 | 兜底返回 `500` 或触发数据损坏告警 |
| `StorageConfigurationError` | `cause?` | 配置项、磁盘名、`StorageRange`、`list` 参数、`presign` 方法、驱动接口或 `putJson(key, undefined)` 非法 | 启动期 Fail-Fast 或修正调用参数 |
| `StorageKeyError` | `cause?` | Key / 前缀为空、含控制字符 / `\` / `..` / 盘符 / UNC / `//`、超长，或触发本地软链接逃逸 | 映射为 `400 Bad Request` |
| `StorageNotFoundError` | `key: string` | `getOrThrow()`、`copy()` 或 `move()` 找不到源对象 | 映射为 `404 Not Found` |
| `StorageDriverError` | `operation: StorageOperation`、`driver: string`、`cause?` | 底层驱动 I/O 异常、磁盘满、S3 网络超时或权限拒绝 | 记录结构化错误日志（含 `cause`），重试/熔断或返回 `502` / `503` |
| `StorageCapabilityError` | `capability: string`、`driver: string` | 调用了驱动不支持的能力（如未配置 `presign`，或向 `S3StorageDriver` 传入非空 `customMetadata`） | 降级为服务端流式代理或调整磁盘配置 |
| `StorageSizeLimitError` | `maxBytes: number`、`actualBytes?: number` | 超出 `StorageOptions.maxObjectSize`，或 `MemoryStorageDriver` 的 `maxBytes` / `maxObjects` | 映射为 `413 Payload Too Large` 或 `400` |
| `StorageClosedError` | `cause?` | 在已关闭的 `Storage`、子视图或 `StorageManager` 上执行任何操作 | 停机排水阶段返回 `503 Service Unavailable` |

### 示例：统一异常映射函数

```ts
import {
  BadRequestError,
  NotFoundError,
  ServiceUnavailableError,
} from "@sunxjs/http";
import {
  StorageClosedError,
  StorageDriverError,
  StorageKeyError,
  StorageNotFoundError,
  StorageSizeLimitError,
} from "@sunxjs/storage";

export function rethrowAsHttpError(error: unknown): never {
  if (error instanceof StorageKeyError) {
    throw new BadRequestError("Invalid storage object key.");
  }
  if (error instanceof StorageSizeLimitError) {
    throw new BadRequestError(`Object exceeds maximum size (${error.maxBytes} bytes).`);
  }
  if (error instanceof StorageNotFoundError) {
    throw new NotFoundError(`Object "${error.key}" not found.`);
  }
  if (error instanceof StorageClosedError || error instanceof StorageDriverError) {
    throw new ServiceUnavailableError("Storage backend temporarily unavailable.");
  }
  throw error;
}
```

---

## 下一步

写完自定义驱动或装饰器后，立即用官方契约测试套件做 10 项全量合规验收：阅读 **[契约测试](/infra/storage/testing)**。
