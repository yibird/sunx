import { RpcCodecError } from "./errors.ts";

/**
 * 可插拔 RPC 负载编解码契约。
 * 默认使用 `JsonRpcCodec`；可替换为 SuperJSON（保留 Date/BigInt/Map/Set）、MessagePack 或压缩编解码器。
 */
export interface RpcCodec {
  /** 编解码器稳定名称（用于诊断与测试）。 */
  readonly name: string;
  /** HTTP Content-Type 媒体类型（如 `"application/json"`）。 */
  readonly contentType: string;
  /** 将业务值编码为字符串或字节数组。 */
  encode(value: unknown): string | Uint8Array;
  /** 将收到的字符串或字节数组还原为业务值。 */
  decode(raw: string | Uint8Array): unknown;
}

const textDecoder = new TextDecoder();

/** 默认零依赖 UTF-8 JSON 编解码器。 */
export class JsonRpcCodec implements RpcCodec {
  readonly name = "json";
  readonly contentType = "application/json";

  encode(value: unknown): string {
    try {
      const serialized = JSON.stringify(value === undefined ? null : value);
      if (serialized === undefined) {
        throw new RpcCodecError("Failed to JSON-encode RPC value: result was undefined.", {
          httpStatus: 500,
        });
      }
      return serialized;
    } catch (error) {
      if (error instanceof RpcCodecError) throw error;
      throw new RpcCodecError(
        `Failed to JSON-encode RPC payload: ${error instanceof Error ? error.message : String(error)}`,
        { httpStatus: 500, cause: error },
      );
    }
  }

  decode(raw: string | Uint8Array): unknown {
    const text = typeof raw === "string" ? raw : textDecoder.decode(raw);
    if (text.trim().length === 0) return undefined;
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new RpcCodecError(
        `Invalid JSON RPC payload: ${error instanceof Error ? error.message : String(error)}`,
        { httpStatus: 400, cause: error },
      );
    }
  }
}

export const defaultJsonRpcCodec: RpcCodec = new JsonRpcCodec();
