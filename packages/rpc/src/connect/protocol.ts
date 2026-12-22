import { RpcCodecError, type RpcError } from "../errors.ts";
import { rpcCodeToGrpcCode, type RpcStatusCode } from "../status.ts";

/** Connect 协议流式结束帧标志位（RFC Connect Protocol）。 */
export const CONNECT_FLAG_END_STREAM = 0x02;
/** 压缩标志位（当前零依赖内核仅支持未压缩帧；收到压缩帧会显式报错）。 */
export const ENVELOPE_FLAG_COMPRESSED = 0x01;
/** gRPC-Web Trailer 帧标志位（MSB = 1）。 */
export const GRPC_WEB_FLAG_TRAILER = 0x80;

export type ConnectWireProtocol =
  | "connect-unary-json"
  | "connect-unary-proto"
  | "connect-stream-json"
  | "connect-stream-proto"
  | "grpc-web-proto"
  | "grpc-web-json"
  | "grpc-web-text-proto"
  | "grpc-web-text-json";

export interface DetectedConnectProtocol {
  readonly wire: ConnectWireProtocol;
  readonly family: "connect" | "grpc-web";
  readonly format: "json" | "proto";
  readonly streaming: boolean;
  readonly base64: boolean;
  readonly responseContentType: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 提取不含 `; charset=...` 参数的小写主媒体类型。 */
export function normalizeMediaType(contentType: string | null | undefined): string {
  if (!contentType) return "";
  const semi = contentType.indexOf(";");
  return (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
}

/**
 * 判断请求是否属于原生 HTTP/2 trailers gRPC（`application/grpc` / `application/grpc+proto` 等，
 * 不包含 `application/grpc-web*`）。
 * `Bun.serve` 无法原生发送 HTTP/2 trailers，因此应显式以 `415 Unsupported Media Type` 拒绝并提示原因。
 */
export function isNativeGrpcContentType(contentType: string | null | undefined): boolean {
  const mime = normalizeMediaType(contentType);
  if (mime.length === 0) return false;
  if (mime.startsWith("application/grpc-web")) return false;
  return mime === "application/grpc" || mime.startsWith("application/grpc+");
}

/** 识别 Connect 或 gRPC-Web 请求的编码格式与传输模式；未命中返回 `undefined`。 */
export function detectConnectProtocol(
  contentType: string | null | undefined,
  methodKind: "unary" | "server_streaming",
): DetectedConnectProtocol | undefined {
  const mime = normalizeMediaType(contentType);

  switch (mime) {
    case "application/json":
      if (methodKind === "server_streaming") return undefined;
      return {
        wire: "connect-unary-json",
        family: "connect",
        format: "json",
        streaming: false,
        base64: false,
        responseContentType: "application/json; charset=utf-8",
      };
    case "application/proto":
      if (methodKind === "server_streaming") return undefined;
      return {
        wire: "connect-unary-proto",
        family: "connect",
        format: "proto",
        streaming: false,
        base64: false,
        responseContentType: "application/proto",
      };
    case "application/connect+json":
      return {
        wire: "connect-stream-json",
        family: "connect",
        format: "json",
        streaming: true,
        base64: false,
        responseContentType: "application/connect+json",
      };
    case "application/connect+proto":
      return {
        wire: "connect-stream-proto",
        family: "connect",
        format: "proto",
        streaming: true,
        base64: false,
        responseContentType: "application/connect+proto",
      };
    case "application/grpc-web":
    case "application/grpc-web+proto":
      return {
        wire: "grpc-web-proto",
        family: "grpc-web",
        format: "proto",
        streaming: true,
        base64: false,
        responseContentType: "application/grpc-web+proto",
      };
    case "application/grpc-web+json":
      return {
        wire: "grpc-web-json",
        family: "grpc-web",
        format: "json",
        streaming: true,
        base64: false,
        responseContentType: "application/grpc-web+json",
      };
    case "application/grpc-web-text":
    case "application/grpc-web-text+proto":
      return {
        wire: "grpc-web-text-proto",
        family: "grpc-web",
        format: "proto",
        streaming: true,
        base64: true,
        responseContentType: "application/grpc-web-text+proto",
      };
    case "application/grpc-web-text+json":
      return {
        wire: "grpc-web-text-json",
        family: "grpc-web",
        format: "json",
        streaming: true,
        base64: true,
        responseContentType: "application/grpc-web-text+json",
      };
    default:
      return undefined;
  }
}

/** 编码 Connect / gRPC-Web 标准 5 字节定长信封帧：`[flags: 1B][length: 4B uint32 BE][payload]`。 */
export function encodeEnvelopeFrame(flags: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + payload.byteLength);
  frame[0] = flags & 0xff;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(1, payload.byteLength, false);
  frame.set(payload, 5);
  return frame;
}

export interface DecodedEnvelopeFrame {
  readonly flags: number;
  readonly data: Uint8Array;
}

/** 解码一个或多个连续 5 字节信封帧，严格检查截断与超大长度。 */
export function decodeEnvelopeFrames(bytes: Uint8Array, maxBytes?: number): DecodedEnvelopeFrame[] {
  const frames: DecodedEnvelopeFrame[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (bytes.byteLength - offset < 5) {
      throw new RpcCodecError(
        "Truncated Connect/gRPC-Web envelope header (expected at least 5 bytes).",
      );
    }
    const flags = bytes[offset]!;
    if ((flags & ENVELOPE_FLAG_COMPRESSED) !== 0) {
      throw new RpcCodecError(
        "Compressed Connect/gRPC-Web envelopes are not enabled on this endpoint.",
      );
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 5);
    const len = view.getUint32(1, false);
    if (maxBytes !== undefined && len > maxBytes) {
      throw new RpcCodecError(`Envelope payload size (${len}) exceeds limit (${maxBytes} bytes).`, {
        httpStatus: 413,
      });
    }
    const end = offset + 5 + len;
    if (end > bytes.byteLength) {
      throw new RpcCodecError("Truncated Connect/gRPC-Web envelope body.");
    }
    frames.push({
      flags,
      data: bytes.subarray(offset + 5, end),
    });
    offset = end;
  }
  return frames;
}

/** 构造 Connect 规范的错误 JSON 负载（`{ code, message }`）。 */
export function encodeConnectErrorJson(error: RpcError): Uint8Array {
  return textEncoder.encode(
    JSON.stringify({
      code: error.rpcCode,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    }),
  );
}

/** 构造 Connect 流式 EndStreamResponse 信封帧（`flags = 0x02`）。 */
export function encodeConnectEndStreamFrame(error?: RpcError): Uint8Array {
  const body = error
    ? {
        error: {
          code: error.rpcCode,
          message: error.message,
        },
      }
    : {};
  return encodeEnvelopeFrame(CONNECT_FLAG_END_STREAM, textEncoder.encode(JSON.stringify(body)));
}

/** 构造 gRPC-Web Trailer 信封帧（`flags = 0x80`，包含 `grpc-status` 与可选 `grpc-message`）。 */
export function encodeGrpcWebTrailerFrame(rpcCode?: RpcStatusCode, message?: string): Uint8Array {
  const grpcStatus = rpcCode === undefined ? 0 : rpcCodeToGrpcCode(rpcCode);
  let text = `grpc-status:${grpcStatus}\r\n`;
  if (message !== undefined && message.length > 0) {
    text += `grpc-message:${encodeURIComponent(message)}\r\n`;
  }
  return encodeEnvelopeFrame(GRPC_WEB_FLAG_TRAILER, textEncoder.encode(text));
}

/** 解析 gRPC-Web Trailer 帧内容为键值对字典。 */
export function decodeGrpcWebTrailers(payload: Uint8Array): Record<string, string> {
  const text = textDecoder.decode(payload);
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const rawVal = line.slice(colon + 1).trim();
    out[key] = key === "grpc-message" ? decodeURIComponent(rawVal) : rawVal;
  }
  return out;
}

/** `application/grpc-web-text` 专用的 Base64 字节编码。 */
export function encodeBase64Bytes(bytes: Uint8Array): Uint8Array {
  return textEncoder.encode(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
  );
}

/** `application/grpc-web-text` 专用的 Base64 字节解码。 */
export function decodeBase64Bytes(bytes: Uint8Array): Uint8Array {
  const text = textDecoder.decode(bytes).trim();
  if (text.length === 0) return new Uint8Array(0);
  const decoded = Buffer.from(text, "base64");
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}
