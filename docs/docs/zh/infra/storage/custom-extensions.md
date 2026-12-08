---
title: 自定义驱动与扩展开发
---

# 自定义驱动与扩展开发

`@sunx/storage` 的扩展性来源于极简的 `StorageDriver` 契约——你只需要关心“如何把物理 Key 的字节存进去、读出来、删掉和列举”，而把安全校验、前缀沙箱、体积保护、流式复制回退、错误包装和监控埋点统统交给 `Storage` 门面。

这一章通过 **4 个完整可运行的实战 Demo**，带你掌握从零写驱动、用装饰器扩展任意驱动、编写自定义观测器，以及用官方契约套件一键验收。

---

## 门面与驱动的职责边界

在动笔写驱动之前，先看清 `Storage` 门面已经替你做了哪些事，避免重复造轮子：

| 职责 | 由 `Storage` 门面统一处理 | 由 `StorageDriver` 实现 |
|---|---|---|
| 关闭状态检查（`StorageClosedError`） | 自动拦截 | 仅需实现幂等的 `close?()`（如有连接/句柄） |
| Key / 前缀安全校验与规范化 | 自动执行 `normalizeStorageKey` / `normalizeStoragePrefix` | 若驱动也可能被独立调用，可顺手调用同一组工具函数 |
| 命名空间 `prefix` 与 `scope()` 隔离 | 自动拼接物理 Key，返回结果自动剥离前缀 | 只处理收到的物理 Key |
| `maxObjectSize` 体积上限保护 | 已知大小预检 + 流式逐块计数并取消上游 | 无需关心（驱动级总容量配额除外） |
| 元数据冻结（`Object.freeze`） | 自动确保返回给业务方的元数据只读不可变 | 返回 `StorageObjectMetadata` 即可 |
| 异常包装与结构化日志 | 非 `StorageError` 自动包装为 `StorageDriverError` 并写日志 | 缺失对象返回 `undefined` / `false`；底层 I/O 错误直接抛出 |
| 观测埋点（`StorageObserver`） | 自动记录耗时、字节数、结果分类，并隔离观测器异常 | 无需侵入埋点代码 |
| 批量删除 `deleteMany` | 驱动未实现时自动去重并以并发 16 逐个调用 `delete()` | **可选**：后端支持原生批量删（如 SQL 事务）时实现 |
| 对象复制 `copy` / 移动 `move` | 驱动未实现 `copy` 时自动走流式 `get` → `put` 回退；`move` 统一编排 | **可选**：后端支持服务端零拷贝时实现 |
| 预签名 `presign` | 校验 `method` / `expiresInSeconds`；驱动未实现时抛出 `StorageCapabilityError` | **可选**：仅在后端支持预签名时实现 |
| 核心读写（6 个必需方法） | 委托至底层驱动 | **必需**：`name`、`put`、`get`、`stat`、`exists`、`delete`、`list` |

---

## Demo 1：从零实现自定义驱动（`SqliteStorageDriver`）

当你的单机或边缘应用希望把小文件、配置快照和业务数据放进同一个 SQLite 文件（方便单文件备份与事务一致性），可以利用 Bun 内置的 `bun:sqlite` 实现一个零外部依赖的 `SqliteStorageDriver`。

下面是一份**完整可运行**且满足全部契约（含 `Range` 切片、`delimiter` 目录折叠、游标分页、事务批量删、原生 `copy` 与可选 `presign`）的实现：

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
} from "@sunx/storage";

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

  // ReadableStream<Uint8Array>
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

  /** 原生服务端复制：无需把字节流回应用层，直接库内复制 */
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

    const contentType = options?.contentType ?? source.content_type ?? inferContentType(dst) ?? null;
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

  /** 支持 prefix、delimiter 折叠与游标分页的列举实现 */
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
    const nextCursor = truncated && page.length > 0
      ? Buffer.from(page[page.length - 1]!.sortKey, "utf8").toString("base64url")
      : undefined;

    return Object.freeze({
      objects: Object.freeze(page.filter((e) => e.kind === "object").map((e) => e.meta)),
      prefixes: Object.freeze(page.filter((e) => e.kind === "prefix").map((e) => e.sortKey)),
      ...(nextCursor ? { cursor: nextCursor } : {}),
      truncated,
    });
  }

  /** 未配置自定义回调时诚实抛出 StorageCapabilityError（SXT7005） */
  presign(key: string, options?: StoragePresignOptions): string | Promise<string> {
    const normalizedKey = normalizeStorageKey(key);
    if (!this.#presign) {
      throw new StorageCapabilityError("presign", this.name);
    }
    return this.#presign(normalizedKey, options);
  }

  /** 保持幂等：重复调用不会报错 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
```

---

## Demo 2：装饰器模式扩展任意驱动（透明 AES-GCM 加密）

因为 `StorageDriver` 契约极简且高度正交，你可以用**装饰器模式**包装任意底层驱动（`MemoryStorageDriver`、`LocalStorageDriver`、`S3StorageDriver` 或自定义的 `SqliteStorageDriver`），无侵入地叠加透明加密、压缩、配额控制或审计日志。

下面的 `EncryptedStorageDriver` 使用标准 Web Crypto `AES-256-GCM`：

- 每次写入生成独立的随机 12 字节 IV，密文格式为 `[4B 魔数 "SXE1"][12B IV][密文 + 16B GCM 认证标签]`（固定开销 32 字节）。
- 将规范化后的物理 `key` 作为 AAD（Additional Authenticated Data）绑定进 GCM 认证标签，**防止攻击者把对象 A 的密文直接复制到对象 B 下绕过校验**。
- 故意不实现 `copy()`，由 `Storage` 门面自动以 `get → put` 方式解密后用新 Key/新 IV 重新加密；故意对 `presign()` 抛出 `StorageCapabilityError`，避免直链把原始密文暴露给未解密客户端。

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
} from "@sunx/storage";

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

  /**
   * @param inner 被包装的任意底层驱动
   * @param rawSecret32Bytes 32 字节（256-bit）AES-GCM 主密钥
   */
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
    return Object.freeze({
      ...raw,
      size,
    });
  }
}
```

使用方式与其他驱动完全一致：

```ts
import { createStorage, S3StorageDriver } from "@sunx/storage";
import { EncryptedStorageDriver } from "./encrypted-storage-driver.ts";

const secretKey = Buffer.from(process.env.STORAGE_ENCRYPTION_KEY_HEX!, "hex"); // 32 bytes
const encryptedS3 = new EncryptedStorageDriver(
  new S3StorageDriver({ bucket: "sensitive-contracts" }),
  secretKey,
);

const vault = createStorage({ driver: encryptedS3, ownsDriver: true });
await vault.put("contracts/c-001.pdf", pdfBytes); // 落到 S3 时已自动 AES-256-GCM 加密
```

---

## Demo 3：自定义 `StorageObserver` 与键 / MIME 工具函数

### 自定义旁路观测器（`StorageObserver`）

`Storage` 会在每次公共操作结束后向 `observer` / `observers` 发出只读 `StorageObservation`：

- 字段包括：`operation`、`driver`、`outcome`（`"success" | "miss" | "error"`）、`durationMs`、`bytes?` 与 `error?`。
- **刻意不包含原始业务 Key**，避免把用户 ID / 文件名打进指标标签导致监控基数爆炸或 PII 泄露。
- 观测器内的同步抛错与异步拒绝都会被 `Storage` 严格隔离，绝不影响业务主流程。

```ts
import {
  createStorage,
  MemoryStorageDriver,
  type StorageObservation,
  type StorageObserver,
} from "@sunx/storage";

class LatencyAndThroughputObserver implements StorageObserver {
  readonly stats = new Map<string, { count: number; misses: number; errors: number; bytes: number; totalMs: number }>();

  onOperation(obs: StorageObservation): void {
    const key = `${obs.driver}:${obs.operation}`;
    const entry = this.stats.get(key) ?? { count: 0, misses: 0, errors: 0, bytes: 0, totalMs: 0 };
    entry.count++;
    entry.totalMs += obs.durationMs;
    if (obs.bytes !== undefined) entry.bytes += obs.bytes;
    if (obs.outcome === "miss") entry.misses++;
    if (obs.outcome === "error") entry.errors++;
    this.stats.set(key, entry);
  }
}

const metricsObserver = new LatencyAndThroughputObserver();
const storage = createStorage({
  driver: new MemoryStorageDriver(),
  // 可与 @sunx/observability 的 storageTelemetry(telemetry, { disk: "uploads" }) 同时组合使用
  observers: [metricsObserver],
  ownsDriver: true,
});

await storage.put("reports/q1.json", JSON.stringify({ revenue: 128000 }));
await storage.get("reports/q1.json");
await storage.get("reports/missing.json"); // outcome === "miss"

console.log(Object.fromEntries(metricsObserver.stats));
await storage.close();
```

### 导出的键规范化与 MIME 推断工具

如果你正在开发自定义驱动、CDN 签名器或权限拦截器，可以直接复用 `@sunx/storage` 导出的 5 个纯函数，保证与内核规则 100% 一致：

```ts
import {
  inferContentType,
  joinStorageKey,
  normalizeStorageKey,
  normalizeStoragePrefix,
  stripStoragePrefix,
} from "@sunx/storage";

// 1. 规范化单个对象 Key（默认剥离单个前导 "/"，拦截 "..", "\\", 控制字符等）
const key = normalizeStorageKey("/avatars/u-42.webp"); // "avatars/u-42.webp"

// 2. 规范化命名空间前缀（list 场景可 preserveTrailingSlash: true 保留目录边界）
const ns = normalizeStoragePrefix("/tenants/acme/"); // "tenants/acme"
const listPrefix = normalizeStoragePrefix("logs/2026/", { preserveTrailingSlash: true }); // "logs/2026/"

// 3. 安全拼接物理 Key（同时校验拼接后的总 UTF-8 字节长度 <= maxKeyLength）
const physicalKey = joinStorageKey(ns, key); // "tenants/acme/avatars/u-42.webp"

// 4. 还原逻辑 Key（不属于该前缀时安全返回 undefined）
const logicalKey = stripStoragePrefix(physicalKey, ns); // "avatars/u-42.webp"
const outside = stripStoragePrefix("tenants/other/avatars/u-42.webp", ns); // undefined

// 5. 根据扩展名推断常见 MIME 类型（内置 37 种常见文本/图片/音视频/字体/压缩格式）
console.log(inferContentType("docs/readme.md")); // "text/markdown; charset=utf-8"
console.log(inferContentType("assets/logo.svg")); // "image/svg+xml"
console.log(inferContentType("archive/raw")); // undefined
```

---

## Demo 4：官方驱动契约测试套件（`@sunx/storage/testing`）

`@sunx/storage/testing` 导出的 `verifyStorageDriverContract()` 不绑定任何测试框架，直接验收一个 `StorageDriver` 的 **10 项核心契约**：

1. 缺失对象语义（`get` / `stat` 返回 `undefined`，`exists` / `delete` 返回 `false`）
2. 文本写入、元数据与覆盖写
3. 0 字节空对象读写
4. 二进制 `Uint8Array`、JSON 与 `ReadableStream<Uint8Array>` 读写
5. `Range` 切片边界（中间区间、读至末尾、空区间 `start === end`、越界 `start >= size`）
6. 可选原生 `copy()`（含缺失源对象报错）
7. `list()` 前缀过滤、`delimiter: "/"` 目录折叠与多页游标分页
8. `delete()` 幂等语义与可选原生 `deleteMany()` 删除计数
9. 可选 `presign()`（自动探测：允许返回有效 URL 或诚实抛出 `StorageCapabilityError`）
10. 可选 `close()`，并在 `finally` 中自动清理本次测试写入的临时对象

```ts
// storage-drivers.test.ts — 运行命令：bun test storage-drivers.test.ts
import { describe, test } from "bun:test";
import { MemoryStorageDriver } from "@sunx/storage";
import { verifyStorageDriverContract } from "@sunx/storage/testing";
import { SqliteStorageDriver } from "./sqlite-storage-driver.ts";
import { EncryptedStorageDriver } from "./encrypted-storage-driver.ts";

describe("自定义 StorageDriver 契约验证", () => {
  test("SqliteStorageDriver（含原生 copy / deleteMany / 自定义 presign / close）", async () => {
    const driver = new SqliteStorageDriver({
      filename: ":memory:",
      presign: (key, opts) =>
        `https://files.example.internal/${key}?method=${opts?.method ?? "GET"}&ttl=${opts?.expiresInSeconds ?? 900}`,
    });

    await verifyStorageDriverContract(driver, {
      prefix: "contract/sqlite",
      presign: true,
      copy: true,
      deleteMany: true,
      close: true,
    });
  });

  test("EncryptedStorageDriver 包装 MemoryStorageDriver", async () => {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const driver = new EncryptedStorageDriver(new MemoryStorageDriver(), secret);

    // presign 省略时自动探测：捕获 StorageCapabilityError（SXT7005）即判定合规
    await verifyStorageDriverContract(driver, {
      copy: false,
      deleteMany: true,
      close: true,
    });
  });
});
```

:::tip 契约测试选项速查（`StorageDriverContractOptions`）

- `prefix?`：测试隔离路径前缀，默认自动生成随机 `sunx-contract/<uuid>`，避免污染真实存储桶数据。
- `presign?`：`true` 强制校验返回有效 URL；`false` 跳过；省略时自动探测（抛出 `StorageCapabilityError` 视为合规）。
- `copy?` / `deleteMany?`：默认在驱动定义了对应方法时自动验证。
- `close?`：默认 `false`；设为 `true` 时在套件末尾验证 `driver.close()`。

:::

---

## 返回导航

- 回到 **[架构与快速上手](./)** 回顾三层设计与多磁盘接入。
- 回到 **[流式传输、安全与多磁盘](./production-guide)** 查阅 HTTP 206 Range、S3 预签名与完整错误码表。
