import type { StorageData, StorageObjectMetadata, StorageRange } from "./contracts.ts";
import { StorageConfigurationError, StorageSizeLimitError } from "./errors.ts";
import { isArrayBuffer, isFunc, isObject, isString, isUint8Array } from "@sunxjs/core/internal";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/** 判断给定数据是否为 Web `ReadableStream`。 */
export function isReadableStream(data: unknown): data is ReadableStream<Uint8Array> {
  return isObject(data) && isFunc((data as ReadableStream<Uint8Array>).getReader);
}

/** 校验 `StorageRange` 合法性：`start` 为非负整数，`end`（如提供）为不小于 `start` 的整数。 */
export function assertValidRange(range: StorageRange | undefined): void {
  if (range === undefined) return;
  if (typeof range !== "object" || range === null) {
    throw new StorageConfigurationError(
      "Storage range must be an object with a non-negative integer start.",
    );
  }
  if (!Number.isInteger(range.start) || range.start < 0) {
    throw new StorageConfigurationError("Storage range.start must be a non-negative integer.");
  }
  if (range.end !== undefined && (!Number.isInteger(range.end) || range.end < range.start)) {
    throw new StorageConfigurationError(
      "Storage range.end must be an integer greater than or equal to range.start.",
    );
  }
}

/**
 * 返回可在读取前直接确定的数据字节大小；对于流式输入 `ReadableStream` 返回 `undefined`。
 */
export function getKnownDataSize(data: StorageData): number | undefined {
  if (isString(data)) return Buffer.byteLength(data, "utf8");
  if (isArrayBuffer(data)) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.size;
  if (isReadableStream(data)) return undefined;
  throw new StorageConfigurationError("Unsupported storage data type.");
}

/** 将分块转换为独立的 `Uint8Array` 视图。 */
function toChunkBytes(chunk: unknown): Uint8Array {
  if (isUint8Array(chunk)) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (isArrayBuffer(chunk)) return new Uint8Array(chunk);
  if (isString(chunk)) return TEXT_ENCODER.encode(chunk);
  throw new StorageConfigurationError(
    "ReadableStream chunk must be a Uint8Array or ArrayBufferView.",
  );
}

/**
 * 对任意 `StorageData` 施加可选的 `maxObjectSize` 体积上限保护：
 * - 已知大小的输入立即校验并抛错；
 * - 流式输入包装为逐块计数的透传 `ReadableStream`，超限时立即中止上游读取且不在内存中无限缓存。
 */
export function enforceMaxObjectSize(
  data: StorageData,
  maxObjectSize: number | undefined,
): StorageData {
  if (maxObjectSize === undefined) {
    // 仍校验输入类型合法性，避免非法值穿透到底层驱动。
    getKnownDataSize(data);
    return data;
  }

  const knownSize = getKnownDataSize(data);
  if (knownSize !== undefined) {
    if (knownSize > maxObjectSize) {
      throw new StorageSizeLimitError(maxObjectSize, knownSize);
    }
    return data;
  }

  const source = data as ReadableStream<Uint8Array>;
  let reader:
    | {
        read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>;
        cancel(reason?: unknown): Promise<void>;
        releaseLock(): void;
      }
    | undefined;
  let total = 0;
  let cancelled = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) {
        controller.close();
        return;
      }
      const activeReader = (reader ??= source.getReader());
      let readResult: { readonly done: boolean; readonly value?: Uint8Array };
      try {
        readResult = await activeReader.read();
      } catch (error) {
        reader = undefined;
        try {
          activeReader.releaseLock();
        } catch {
          // 忽略已释放锁。
        }
        throw error;
      }
      const { done, value } = readResult;
      if (done) {
        reader = undefined;
        activeReader.releaseLock();
        controller.close();
        return;
      }
      let chunk: Uint8Array;
      try {
        chunk = toChunkBytes(value);
      } catch (error) {
        reader = undefined;
        try {
          await activeReader.cancel(error);
        } catch {
          // 忽略上游 cancel 异常以保留原始块类型错误。
        } finally {
          activeReader.releaseLock();
        }
        throw error;
      }
      total += chunk.byteLength;
      if (total > maxObjectSize) {
        const limitError = new StorageSizeLimitError(maxObjectSize, total);
        reader = undefined;
        try {
          await activeReader.cancel(limitError);
        } catch {
          // 上游 cancel 失败不掩盖真实的超限错误。
        } finally {
          activeReader.releaseLock();
        }
        controller.error(limitError);
        return;
      }
      if (chunk.byteLength > 0) {
        controller.enqueue(chunk);
      }
    },
    async cancel(reason) {
      cancelled = true;
      if (!reader) {
        await source.cancel(reason).catch(() => undefined);
        return;
      }
      const activeReader = reader;
      reader = undefined;
      try {
        await activeReader.cancel(reason);
      } finally {
        activeReader.releaseLock();
      }
    },
  });
}

/** 合并多个 `Uint8Array` 切片为单个连续数组；单片时直接复用避免多余拷贝。 */
export function concatBytes(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (totalLength === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/**
 * 将任意 `StorageData` 规范化为独立的 `Uint8Array` 拷贝，并在读取过程中实时校验 `maxBytes` 上限。
 */
export async function toUint8Array(data: StorageData, maxBytes?: number): Promise<Uint8Array> {
  const knownSize = getKnownDataSize(data);
  if (knownSize !== undefined && maxBytes !== undefined && knownSize > maxBytes) {
    throw new StorageSizeLimitError(maxBytes, knownSize);
  }

  if (isString(data)) {
    return TEXT_ENCODER.encode(data);
  }
  if (isUint8Array(data)) {
    return data.slice();
  }
  if (isArrayBuffer(data)) {
    return new Uint8Array(data.slice(0));
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  if (data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }

  // 流式输入（getKnownDataSize 已校验为 ReadableStream）：逐块读取并在拼接前校验上限。
  const reader = (data as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = toChunkBytes(value);
      total += chunk.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        const limitError = new StorageSizeLimitError(maxBytes, total);
        await reader.cancel(limitError).catch(() => undefined);
        throw limitError;
      }
      if (chunk.byteLength > 0) {
        chunks.push(chunk);
      }
    }
    if (total === 0) return new Uint8Array(0);
    // 单块流仅拷贝一次以隔离调用方缓冲区；多块流直接单次合并写入最终缓冲区。
    if (chunks.length === 1) return chunks[0]!.slice();
    return concatBytes(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

/** 将字节数组包装为单块（空数组则直接关闭）的 `ReadableStream<Uint8Array>`。 */
export function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const copy = bytes.byteLength === 0 ? undefined : bytes.slice();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (copy !== undefined) {
        controller.enqueue(copy);
      }
      controller.close();
    },
  });
}

/** 完整读取 `ReadableStream<Uint8Array>` 并返回连续的 `Uint8Array`。 */
export async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = toChunkBytes(value);
      if (chunk.byteLength > 0) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    }
    return concatBytes(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

/** 读取字节流并按 UTF-8 解码为字符串。 */
export async function streamToText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const bytes = await streamToBytes(stream);
  return TEXT_DECODER.decode(bytes);
}

/** 读取字节流并解析为 JSON 值。 */
export async function streamToJson<T = unknown>(stream: ReadableStream<Uint8Array>): Promise<T> {
  const text = await streamToText(stream);
  return JSON.parse(text) as T;
}

/** 基于 Bun 原生 SHA-256 计算带双引号的标准 ETag。 */
export function computeEtag(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return `"${hasher.digest("hex")}"`;
}

/** 判断对象元数据（含嵌套 `customMetadata`）是否已冻结。 */
export function isMetadataFrozen(meta: StorageObjectMetadata): boolean {
  return (
    Object.isFrozen(meta) &&
    (meta.customMetadata === undefined || Object.isFrozen(meta.customMetadata))
  );
}

/** 冻结 `StorageObjectMetadata`，确保调用方无法篡改内部状态；已冻结且无需改写时直接复用。 */
export function freezeMetadata(meta: StorageObjectMetadata): StorageObjectMetadata {
  if (isMetadataFrozen(meta)) {
    return meta;
  }
  const customMetadata =
    meta.customMetadata === undefined
      ? undefined
      : Object.isFrozen(meta.customMetadata)
        ? meta.customMetadata
        : Object.freeze({ ...meta.customMetadata });

  const frozen: {
    key: string;
    size: number;
    contentType?: string;
    etag?: string;
    lastModified?: Date;
    customMetadata?: Readonly<Record<string, string>>;
  } = {
    key: meta.key,
    size: meta.size,
  };
  if (meta.contentType !== undefined) frozen.contentType = meta.contentType;
  if (meta.etag !== undefined) frozen.etag = meta.etag;
  if (meta.lastModified !== undefined) frozen.lastModified = new Date(meta.lastModified.getTime());
  if (customMetadata !== undefined) frozen.customMetadata = customMetadata;
  return Object.freeze(frozen);
}
